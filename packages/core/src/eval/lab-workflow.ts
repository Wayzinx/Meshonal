import { canonicalJson, sha256 } from '../util/hash.js'
import { extractJsonBlock } from '../util/json-block.js'
import { gradeOutput, resolveFieldPath, type GradeOutcome, type HybridGraderSpec, type RubricJudgeFn } from './graders.js'
import type { AgentTrace } from './trace.js'
import { replayRedactor } from './replay-context.js'

export type LabNodeKind = 'input' | 'agent' | 'extract' | 'includes' | 'excludes' | 'equals' | 'tool' | 'forbid' | 'tokens' | 'judge' | 'aggregate'

export interface LabNode {
  id: string
  kind: LabNodeKind
  x: number
  y: number
  value?: string
  limit?: number
  weight?: number
}
export interface LabWorkflow {
  nodes: LabNode[]
  edges: Array<{ source: string; target: string }>
}

export interface LabTemplate {
  id: string
  name: string
  savedAt: string
  workflow: LabWorkflow
}

export interface LabScore {
  id: string
  outcome: GradeOutcome
  score?: number
  reason: string
  excerpt?: string
}
export interface LabVerdict {
  checks: LabScore[]
  outcome: GradeOutcome
  score?: number
  scope: 'output' | 'trajectory' | 'manual'
}

const scoringKinds: LabNodeKind[] = ['includes', 'excludes', 'equals', 'tool', 'forbid', 'tokens', 'judge']
const processKinds: LabNodeKind[] = ['tool', 'forbid', 'tokens']

export function labWorkflowHash(flow: LabWorkflow) {
  const nodes = flow.nodes.map(({ x, y, ...n }) => n).sort((a, b) => a.id.localeCompare(b.id))
  const edges = [...flow.edges].sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)))
  return sha256(canonicalJson({ nodes, edges }))
}

/** 只接受声明式的分支。图结构决定各个评分器消费完整输出还是某个字段，拒绝脚本和任意命令。 */
export function validateLabWorkflow(raw: LabWorkflow, redact = replayRedactor()): LabWorkflow {
  if (!raw || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges) || raw.nodes.length > 24 || raw.edges.length > 48) throw new Error('请提供最多 24 个节点、48 条连线的评测工作流')
  const nodes = raw.nodes.map((n): LabNode => {
    if (!n || typeof n.id !== 'string' || !/^[\w-]{1,60}$/.test(n.id) || !['input', 'agent', 'extract', ...scoringKinds, 'aggregate'].includes(n.kind)) throw new Error('评测节点类型或标识无效')
    const { id, kind, x, y } = n
    if (![x, y].every(v => Number.isFinite(v) && Math.abs(v) <= 50_000)) throw new Error('流程图坐标无效')
    const node: LabNode = { id, kind, x, y }
    if (['includes', 'excludes', 'equals', 'extract', 'tool', 'forbid', 'judge'].includes(kind)) {
      if (typeof n.value !== 'string' || !n.value.trim() || n.value.length > 4000) throw new Error('请为字段提取、评分或裁判节点填写内容')
      if (redact(n.value) !== n.value) throw new Error('请移除规则中的凭据')
      node.value = n.value
      if (kind === 'extract' && (!/^\$?\.?[\w\u4e00-\u9fff-]+(?:\.[\w\u4e00-\u9fff-]+){0,15}$/.test(n.value) || /(?:^|\.)(?:constructor|prototype|__proto__)(?:\.|$)/.test(n.value))) {
        throw new Error('字段请用点分路径，例如 result.items.0.name')
      }
    }
    if (kind === 'tokens' || kind === 'judge') {
      const limit = n.limit ?? -1
      if (!Number.isInteger(limit) || limit < 0 || limit > (kind === 'judge' ? 100 : 10_000_000)) throw new Error('请检查用量上限或裁判通过阈值')
      node.limit = limit
    }
    if (scoringKinds.includes(kind)) {
      node.weight = n.weight ?? 1
      if (!Number.isInteger(node.weight) || node.weight < 1 || node.weight > 100) throw new Error('评分权重须为 1 到 100 的整数')
    }
    return node
  })
  const byId = new Map(nodes.map(n => [n.id, n]))
  if (byId.size !== nodes.length) throw new Error('评测节点标识重复')
  for (const kind of ['input', 'agent', 'aggregate']) {
    if (nodes.filter(n => n.kind === kind).length !== 1) throw new Error('需要唯一的输入、执行和汇总节点')
  }
  if (nodes.filter(n => n.kind === 'judge').length > 1) throw new Error('每个工作流最多使用一个模型裁判')
  const keys = new Set<string>()
  const checks = nodes.filter(n => scoringKinds.includes(n.kind))
  const edges = raw.edges.map(edge => {
    const a = byId.get(edge?.source), b = byId.get(edge?.target)
    if (!a || !b) throw new Error('连线引用了不存在的节点')
    const key = a.id + ':' + b.id
    if (keys.has(key)) throw new Error('请删除重复连线')
    keys.add(key)
    const valid = a.kind === 'input' && b.kind === 'agent'
      || a.kind === 'agent' && (b.kind === 'extract' || scoringKinds.includes(b.kind) || !checks.length && b.kind === 'aggregate')
      || a.kind === 'extract' && scoringKinds.includes(b.kind) && !processKinds.includes(b.kind)
      || scoringKinds.includes(a.kind) && b.kind === 'aggregate'
    if (!valid) throw new Error('请依次连接输入、执行、可选字段提取、评分和汇总。过程评分直接连接执行节点。')
    return { source: a.id, target: b.id }
  })
  for (const node of nodes) {
    const inputs = edges.filter(e => e.target === node.id)
    if (node.kind !== 'input' && (node.kind === 'aggregate' ? !inputs.length : inputs.length !== 1)) throw new Error('除汇总外，每个下游节点需要且只能有一个输入')
    if (node.kind !== 'aggregate' && !edges.some(e => e.source === node.id)) throw new Error('存在未接入汇总的节点，请补齐连线')
  }
  return { nodes, edges }
}

function specFor(n: LabNode): HybridGraderSpec {
  const { id, value } = n
  switch (n.kind) {
    case 'includes': case 'excludes': return { deterministic: [{ id, kind: 'includes', value: value!, negate: n.kind === 'excludes' }] }
    case 'equals': return { deterministic: [{ id, kind: 'field_assert', path: 'text', op: 'equals', value }] }
    case 'tokens': return { scope: 'trajectory', trajectory: [{ id, kind: 'max_tokens', max: n.limit! }] }
    case 'tool': case 'forbid': return { scope: 'trajectory', trajectory: [{ id, kind: n.kind === 'tool' ? 'must_call_tools' : 'forbid_tools', tools: [value!], ...(n.kind === 'tool' ? { requireOk: false } : {}) }] }
    case 'judge': return { rubric: { id, dimensions: [{ id, name: '回答质量', weight: 1, criteria: value! }], threshold: n.limit! } }
    default: throw new Error('未知评分节点')
  }
}

export async function gradeLabOutput(flow: LabWorkflow, args: {
  output: string; trace: AgentTrace; toolsVisible: boolean; judge?: RubricJudgeFn; judgeModel?: string
}): Promise<LabVerdict> {
  const nodes = flow.nodes.filter(n => scoringKinds.includes(n.kind))
  if (!nodes.length) return { outcome: 'insufficient', scope: 'manual', checks: [] }
  const checks: LabScore[] = []
  const scope = nodes.every(n => processKinds.includes(n.kind)) ? 'trajectory' : 'output'
  let score = 0, totalWeight = 0
  for (const node of nodes) {
    const parent = flow.edges.find(e => e.target === node.id)!.source
    const extract = flow.nodes.find(n => n.id === parent && n.kind === 'extract')
    let text = args.output
    if (extract) {
      let data: unknown
      try { data = JSON.parse(text) } catch { data = extractJsonBlock(text) }
      const result = resolveFieldPath(data, extract.value!)
      if (result === undefined || typeof result === 'function') {
        checks.push({ id: node.id, score: 0, outcome: 'fail', reason: '无法从输出的 JSON 中提取 ' + extract.value })
        totalWeight += node.weight ?? 1
        continue
      }
      text = typeof result === 'string' ? result : JSON.stringify(result)
    }
    if ((node.kind === 'tool' || node.kind === 'forbid') && !args.toolsVisible) {
      checks.push({ id: node.id, outcome: 'insufficient', reason: '执行器没有提供工具事件，无法判断' })
      continue
    }
    const result = await gradeOutput({ text, structured: { text }, trace: args.trace }, specFor(node), {
      judge: args.judge, judgeModel: args.judgeModel,
    })
    const reason = result.checks[0]?.reason ?? '未产生评分证据'
    checks.push({ id: node.id, outcome: result.outcome, score: result.outcome === 'insufficient' ? undefined : result.score, reason: reason.slice(0, 2000), excerpt: extract ? text.slice(0, 320) : undefined })
    const weight = node.weight ?? 1
    totalWeight += weight
    score += result.score * weight
  }
  const incomplete = checks.some(c => c.outcome === 'insufficient')
  return { scope, checks, score: incomplete ? undefined : Math.round(score / totalWeight),
    outcome: incomplete ? 'insufficient' : checks.some(c => c.outcome === 'fail') ? 'fail' : 'pass' }
}
