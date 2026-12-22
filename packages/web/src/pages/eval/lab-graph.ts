import type { LabNode, LabNodeKind, LabWorkflow } from '@meshonal/core'

export const titles: Record<LabNodeKind, string> = {
  input: '冻结输入', agent: '执行 Agent', extract: '提取 JSON 字段', includes: '包含文本', excludes: '排除文本',
  equals: '精确相等', tokens: 'Token 上限', tool: '要求调用工具', forbid: '禁止调用工具', judge: '模型裁判', aggregate: '汇总结果',
}

export const addKinds: LabNodeKind[] = ['includes', 'excludes', 'equals', 'extract', 'tool', 'forbid', 'tokens', 'judge']
export const scores = (n: LabNode) => addKinds.includes(n.kind) && n.kind !== 'extract'
export const consumesText = (kind: LabNodeKind) => ['includes', 'excludes', 'equals', 'judge'].includes(kind)

export function startingFlow(): LabWorkflow {
  return {
    nodes: [
      { id: 'input', kind: 'input', x: 0, y: 0 },
      { id: 'agent', kind: 'agent', x: 222, y: 0 },
      { id: 'end', kind: 'aggregate', x: 490, y: 0 },
    ],
    edges: [{ source: 'input', target: 'agent' }, { source: 'agent', target: 'end' }],
  }
}

export function layoutFlow(flow: LabWorkflow) {
  const inputs = flow.nodes.filter(n => n.kind === 'extract')
  const checks = flow.nodes.filter(scores)
  const left = inputs.length ? 650 : 440
  // 同一字段的评分器占连续行，直接评分的分支在另一侧，不穿过提取节点。
  const rows = new Map<string, number>()
  let cursor = 0
  for (const field of inputs) {
    const children = checks.filter(n => flow.edges.some(e => e.source === field.id && e.target === n.id))
    const size = Math.max(1, children.length)
    rows.set(field.id, cursor + (size - 1) / 2)
    children.forEach((child, index) => rows.set(child.id, cursor + index))
    cursor += size
  }
  const split = cursor
  for (const check of checks) if (!rows.has(check.id)) rows.set(check.id, cursor++)
  const middle = (cursor - 1) / 2
  const center = split && cursor > split ? split - 0.5 : middle
  const y = (row: number) => (row - middle) * 112
  return { ...flow, nodes: flow.nodes.map(n => {
    if (n.kind === 'input') return { ...n, x: 0, y: y(center) }
    if (n.kind === 'agent') return { ...n, x: 215, y: y(center) }
    if (n.kind === 'aggregate') return { ...n, x: left + (checks.length ? 234 : 0), y: 0 }
    return { ...n, x: n.kind === 'extract' ? 430 : left, y: y(rows.get(n.id)!) }
  }) }
}

export function deleteNode(flow: LabWorkflow, id: string): LabWorkflow {
  const agent = flow.nodes.find(n => n.kind === 'agent')!.id
  const end = flow.nodes.find(n => n.kind === 'aggregate')!.id
  const nodes = flow.nodes.filter(n => n.id !== id)
  const edges = flow.edges.filter(e => e.target !== id).map(e => e.source === id ? { source: agent, target: e.target } : e)
    .filter(e => e.source !== agent || e.target !== end)
  if (!nodes.some(scores)) edges.push({ source: agent, target: end })
  return { nodes, edges }
}

export function connectFlow(flow: LabWorkflow, source: string, target: string) {
  const a = flow.nodes.find(n => n.id === source), b = flow.nodes.find(n => n.id === target)
  if (!a || !b) return
  if (!(a.kind === 'input' && b.kind === 'agent'
    || a.kind === 'agent' && (scores(b) || b.kind === 'extract' || b.kind === 'aggregate' && !flow.nodes.some(scores))
    || a.kind === 'extract' && consumesText(b.kind)
    || scores(a) && b.kind === 'aggregate')) return
  const edges = flow.edges.filter(e => e.target !== target || b.kind === 'aggregate' && e.source !== source)
  return { ...flow, edges: [...edges, { source, target }] }
}

export function addNode(flow: LabWorkflow, kind: LabNodeKind, id: string, selected?: LabNode): LabWorkflow {
  const agent = flow.nodes.find(n => n.kind === 'agent')!.id
  const end = flow.nodes.find(n => n.kind === 'aggregate')!.id
  const node: LabNode = { id, kind, x: 0, y: 0 }
  if (kind === 'tokens') node.limit = 4000
  if (kind === 'judge') node.limit = 80
  if (scores(node)) node.weight = 1
  const source = selected?.kind === 'extract' && consumesText(kind) ? selected.id : agent
  const edges = [...flow.edges.filter(e => !scores(node) || !(e.source === agent && e.target === end)).map(e => ({ ...e })), { source, target: id }]
  if (scores(node)) edges.push({ source: id, target: end })
  if (kind === 'extract' && selected && consumesText(selected.kind)) {
    const parent = edges.find(e => e.target === selected.id)
    if (parent) parent.source = id
  }
  return layoutFlow({ nodes: [...flow.nodes, node], edges })
}

export function flowProblem(flow: LabWorkflow) {
  if (flow.nodes.length > 24) return '工作流最多支持 24 个节点'
  if (flow.nodes.filter(n => n.kind === 'judge').length > 1) return '每个工作流只能使用一个模型裁判'
  for (const n of flow.nodes) {
    if (scores(n) && (!Number.isInteger(n.weight) || n.weight! < 1 || n.weight! > 100)) return '权重应为 1 至 100 的整数'
    if ((n.kind === 'judge' || n.kind === 'tokens') && (!Number.isInteger(n.limit) || n.limit! < 0 || n.limit! > (n.kind === 'judge' ? 100 : 10000000))) return '请检查分数和用量上限'
    if (n.kind !== 'input' && !flow.edges.some(e => e.target === n.id) || n.kind !== 'aggregate' && !flow.edges.some(e => e.source === n.id)) return '请连接「' + titles[n.kind] + '」的上下游'
    if (addKinds.includes(n.kind) && n.kind !== 'tokens' && !n.value?.trim()) return '请填写「' + titles[n.kind] + '」的内容'
  }
  return ''
}

export function nodeInfo(n: LabNode, count: number) {
  if (n.kind === 'aggregate') return count ? count + ' 条规则 · 加权平均' : '人工比较'
  if (n.kind === 'input') return '选中步骤的上下文'
  if (n.kind === 'agent') return '对照与实验分支'
  if (n.kind === 'tokens') return '≤ ' + n.limit + ' tokens'
  if (n.kind === 'judge') return '≥ ' + n.limit + ' 分 · ' + (n.value || '待填写标准')
  return n.value || '待填写'
}

