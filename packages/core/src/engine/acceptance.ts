import type { ArtifactRecord, ArtifactRef, EvidenceOrigin, GateCheck, GateCheckResult, GateEditSummary } from '../types.js'
import { productChunks } from '../delivery/code-state.js'
import { summaryOrigin } from '../delivery/evidence.js'
import { runGateEdits } from '../delivery/gate-edits.js'
import { readArtifactData } from '../insights/artifacts.js'
import { buildTraceGraph } from '../insights/trace.js'
import type { Entry } from './graph.js'
import type { NodeHost } from './nodes/host.js'
import { RUBRIC_SCHEMA } from './nodes/schemas.js'

type AcceptanceCheck = Extract<GateCheck, { kind: 'acceptance' }>

/** 本次运行里产出过这些产物的角色。 */
function producersOf(host: NodeHost, artifacts: ArtifactRecord[]): Set<string> {
  const producers = new Set<string>()
  for (const version of artifacts.flatMap((artifact) => artifact.versions)) {
    if (version.producedBy?.runId !== host.state.runId) continue
    const producer = host.graph.get(version.producedBy.nodeId)?.def
    if (producer?.kind === 'agent') producers.add(producer.role)
    if (version.author.type === 'agent') producers.add(version.author.role)
  }
  return producers
}

/** 真的改了产品代码的 diff：自动化脚本、文档也登记成 code-change，写它们的角色照样可以执行用例。 */
async function productChanges(host: NodeHost, artifacts: ArtifactRecord[]): Promise<ArtifactRecord[]> {
  const { workspaces, config } = host.deps.stores
  const kept = await Promise.all(artifacts.filter((artifact) => artifact.kind === 'code-change').map(async (artifact) => {
    const nodeId = artifact.versions.at(-1)!.producedBy?.nodeId
    const repo = nodeId && host.state.nodes[nodeId]?.worktree?.repo
    if (['test', 'docs'].includes(config.repos?.find((item) => item.id === repo)?.purpose ?? '')) return []
    const content = (await workspaces.readArtifact({ workspace: host.state.requirementId, path: artifact.path }))?.toString('utf8') ?? ''
    return !/^diff --git /m.test(content) || productChunks(content).size ? [artifact] : []
  }))
  return kept.flat()
}

/** 用例结果能不能作数（docs/design/50 §2）：谁写的、测的是不是现在的代码。能用时返回 undefined。 */
async function rejectEvidence(host: NodeHost, origin: EvidenceOrigin, need: NonNullable<AcceptanceCheck['evidence']>, artifacts: ArtifactRecord[]): Promise<string | undefined> {
  const where = origin.nodeId ? `在「${host.graph.get(origin.nodeId)?.def.title || origin.nodeId}」里` : ''
  if (need === 'platform' && origin.by === 'agent') return `用例结果是 ${origin.who} ${where}自己写的，平台没有执行过；请改由脚本节点执行用例`
  if (need === 'platform' && origin.by === 'unknown') return '用例结果来源不明：不是任何节点产出的，请重跑用例'
  if (need === 'independent' && origin.by === 'agent' && producersOf(host, await productChanges(host, artifacts)).has(origin.who!)) {
    return `用例结果是 ${origin.who} ${where}自己写的，代码也是它写的；请改由脚本节点或另一个角色执行用例`
  }
  return origin.stale && `${origin.stale}，需要重跑用例`
}

async function evaluateAcceptance(host: NodeHost, entry: Entry, { id, role, evidence: need = 'independent' }: AcceptanceCheck): Promise<GateCheckResult> {
  const { workspaces } = host.deps.stores
  const requirementId = host.state.requirementId
  const data = await readArtifactData(workspaces, requirementId)
  const graph = buildTraceGraph(requirementId, requirementId, data)
  const details = await Promise.all([...data.acs].map(async ([ac, title]) => {
    const caseIds = graph.edges.filter((edge) => edge.rel === 'covers' && edge.to === ac).map((edge) => edge.from)
    const cases = await Promise.all(caseIds.map(async (caseId) => {
      const evidence = graph.edges.filter((edge) => edge.rel === 'verifies' && edge.to === caseId)
        .map((edge) => graph.nodes.find((node) => node.id === edge.from)?.ref)
        .filter((ref): ref is ArtifactRef => ref !== undefined && ref.path !== 'evidence/summary.json')
      const readable = await Promise.all(evidence.map(async (ref) => !!(await workspaces.readArtifact(ref))?.toString().trim()))
      return { id: caseId, status: data.results.get(caseId) ?? 'not_run', evidence: evidence.filter((_, index) => readable[index]),
        pass: data.results.get(caseId) === 'passed' && readable.some(Boolean) }
    }))
    return { ac, title, cases, pass: cases.length > 0 && cases.every((testCase) => testCase.pass) }
  }))
  const evidence = await summaryOrigin(host.deps.stores, requirementId, data.artifacts, host.state.runId)
  const mode = host.deps.stores.config.guard?.gateEdit?.mode ?? 'observe'
  const gateEdits = mode === 'off' ? undefined : await runGateEdits(host.deps.stores, host.state.runId)
  const basis: { evidence?: EvidenceOrigin; gateEdits?: GateEditSummary } = { ...(evidence ? { evidence } : {}), ...(gateEdits ? { gateEdits } : {}) }
  const fail = (message: string): GateCheckResult => ({ id, pass: false, details, message, ...basis })

  if (!details.length) return fail('交付校验未通过：没有验收标准 AC')
  const problems = [
    details.every((item) => item.pass) ? undefined : '存在无用例、未通过或缺少证据的 AC',
    evidence && await rejectEvidence(host, evidence, need, data.artifacts),
    mode === 'enforce' && gateEdits?.strong ? `改动扫描命中强规则：${gateEdits.text}` : undefined,
  ].filter(Boolean)
  if (problems.length) return fail(`交付校验未通过：${problems.join('；')}`)
  if (!role) return { id, pass: true, details, ...basis }
  const producers = producersOf(host, data.artifacts.filter((artifact) => artifact.kind === 'case' || artifact.kind === 'code-change'))
  if (producers.has(role)) return fail(`交付校验角色 ${role} 与本运行的用例 / 代码产出角色相同`)
  if (evidence?.by === 'agent' && evidence.who === role) return fail(`交付校验角色 ${role} 就是填写用例结果的角色`)
  const review = await host.model(entry, host.context(entry), role,
    `独立复核交付校验。逐条确认 AC 的用例、最近执行结果与证据，不得以作者自述作为通过依据。输出 score、pass、message。\n${JSON.stringify(details)}`, RUBRIC_SCHEMA) as GateCheckResult
  return { id, pass: review.pass === true, message: review.message, score: review.score, details, ...basis }
}

export async function checkAcceptance(host: NodeHost, entry: Entry, check: AcceptanceCheck): Promise<GateCheckResult> {
  try {
    const result = await evaluateAcceptance(host, entry, check)
    return { ...result, status: result.pass ? 'pass' : 'fail' }
  } catch (error) {
    return { id: check.id, pass: false, status: 'error', message: `交付校验执行失败：${error instanceof Error ? error.message : String(error)}；请修复材料或检查服务后重试` }
  }
}
