import type { ReleaseDecision } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import type { ArtifactRecord, RunState, WorkflowSnapshot } from '../types.js'
import { releaseBasis } from '../delivery/evidence.js'
import { buildRunGraph, stageProgress } from './graph.js'
import { releaseVerdict } from './outcome.js'

const DECISION_FILE = /(?:^|\/)release-decision\.json$/
type Parsed = Pick<ReleaseDecision, 'verdict' | 'label' | 'reason' | 'blockers'> | undefined
/** 判定内容按 sha256 不变，解析一次就够；需求列表会反复读同一份。 */
const parsed = new Map<string, Parsed>()

function parseDecision(content: string, english: boolean): Parsed {
  let data: Record<string, unknown>
  try { data = JSON.parse(content) as Record<string, unknown> } catch { return undefined }
  const label = [data?.decision, data?.verdict, data?.conclusion].find((value): value is string => typeof value === 'string' && value.trim() !== '')
  const verdict = label && releaseVerdict(label, english)
  if (!label || !verdict) return undefined
  const blockers = Array.isArray(data.blockers) ? data.blockers.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []
  return { verdict, label: label.trim(), ...(typeof data.reason === 'string' && data.reason.trim() ? { reason: data.reason.trim() } : {}), ...(blockers.length ? { blockers } : {}) }
}

/**
 * 流程产出的准出判定：文件名是 release-decision.json，或 kind 为 verdict 且内容写了「准出」结论。
 * 只认当前主运行开始之后产出的，重跑之后不能拿上一次的结论顶着。
 */
async function decisionFromArtifacts(stores: ProjectStores, requirementId: string, artifacts: ArtifactRecord[], run: RunState, snapshot: WorkflowSnapshot): Promise<ReleaseDecision | undefined> {
  const candidates = artifacts
    .filter((record) => (DECISION_FILE.test(record.path) || record.kind === 'verdict') && record.path.endsWith('.json'))
    .map((record) => ({ record, version: record.versions.find((item) => item.version === record.final?.version) ?? record.versions.at(-1)! }))
    .filter(({ version }) => version.sha256 !== '' && Date.parse(version.createdAt) >= Date.parse(run.startedAt))
    .sort((a, b) => b.version.createdAt.localeCompare(a.version.createdAt))
  for (const { record, version } of candidates) {
    if (!parsed.has(version.sha256)) {
      const content = await stores.workspaces.readArtifact({ workspace: requirementId, path: record.path, version: version.version }).catch(() => undefined)
      if (!content) continue
      if (parsed.size > 500) parsed.clear()
      parsed.set(version.sha256, parseDecision(content.toString('utf8'), DECISION_FILE.test(record.path)))
    }
    const decision = parsed.get(version.sha256)
    if (decision) return { ...decision, source: 'artifact', path: record.path, version: version.version, runId: version.producedBy?.runId, nodeId: version.producedBy?.nodeId, at: version.createdAt,
      basis: await releaseBasis(stores, requirementId, artifacts, { run, snapshot }, version) }
  }
  return undefined
}

/** 没有判定文件时，看最终阶段的人工审批：有人拒绝就是不准出，全部同意才算准出。 */
function decisionFromSignoff(snapshot: WorkflowSnapshot, run: RunState): ReleaseDecision | undefined {
  const last = stageProgress(snapshot, run).at(-1)
  const signed = buildRunGraph(snapshot, run).nodes.filter((node) => node.stage === last?.id && node.kind === 'human').flatMap((node) => {
    const state = run.nodes[node.id]
    const decision = (state?.result as { decision?: string } | undefined)?.decision
    return decision === 'approve' || decision === 'reject' ? [{ node, decision, at: state?.endedAt ?? run.endedAt ?? run.startedAt }] : []
  })
  const rejected = signed.find((item) => item.decision === 'reject')
  const chosen = rejected ?? (run.status === 'succeeded' ? signed.at(-1) : undefined)
  if (!chosen) return undefined
  return { verdict: rejected ? 'blocked' : 'pass', label: `${chosen.node.title}：${rejected ? '拒绝' : '同意'}`, source: 'signoff', runId: run.runId, nodeId: chosen.node.id, at: chosen.at }
}

/** 判定文件优先于签字：人点"同意"可能只是同意按「不准出」结论出报告，不能把它翻成准出。 */
export async function releaseDecision(stores: ProjectStores, requirementId: string, run: RunState, snapshot: WorkflowSnapshot): Promise<ReleaseDecision | undefined> {
  const artifacts = await stores.workspaces.listArtifacts(requirementId)
  const decision = await decisionFromArtifacts(stores, requirementId, artifacts, run, snapshot)
  if (decision) return decision
  const signoff = decisionFromSignoff(snapshot, run)
  return signoff && { ...signoff, basis: await releaseBasis(stores, requirementId, artifacts, { run, snapshot }) }
}
