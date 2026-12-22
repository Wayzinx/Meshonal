import type { RunState } from '../types.js'
import { goalProofIdentity, type GoalDriveObservation, type GoalDriveRecord } from './drive.js'
import { isLeadRun } from './news.js'
import { goalDefinitionHash } from './service.js'
import type { RequirementGoalView } from './types.js'

/** 连续成功完成但没有必选验收项闭环的工作运行达到该次数后提示长期停滞。 */
export const GOAL_OBSERVATION_THRESHOLD = 6
const OBSERVED_LIMIT = 100
const SETTLED = new Set(['succeeded', 'failed', 'cancelled'])

export const fulfilled = (goal: RequirementGoalView): boolean => goal.completion.total > 0 && goal.completion.met === goal.completion.total

/**
 * 长期停滞观测：只看已结算的非 Lead 工作运行和真实必选验收完成集合。
 * 派发成功不清零；只有验收项真实推进或目标定义变化才重置计数，这时 progressed 为 true。
 * 没有变化返回 undefined，调用方不用写盘。
 */
export function observeOutcomes(record: GoalDriveRecord, goal: RequirementGoalView, runs: RunState[], now: number): { observation: GoalDriveObservation; progressed: boolean } | undefined {
  // 只观察最近结算窗口；observed 的上限与候选窗口一致，淘汰的历史 ID 不会下一轮重新入选。
  // 按结算时刻而非启动时刻排序，使长期在途的旧运行完成后仍能进入窗口。
  const settled = runs.filter((run) => !isLeadRun(run) && SETTLED.has(run.status))
    .sort((a, b) => (a.endedAt ?? a.startedAt).localeCompare(b.endedAt ?? b.startedAt) || a.runId.localeCompare(b.runId))
    .slice(-OBSERVED_LIMIT)
  const metCriteria = goal.criteria.filter((criterion) => criterion.required && criterion.status === 'met' && criterion.evidence.length > 0)
  const metRequired = metCriteria.map((criterion) => criterion.id).sort()
  const criteriaFingerprint = metRequired.join('|')
  const goalHash = goalDefinitionHash(goal)
  const prev = record.observation
  const observation: GoalDriveObservation = prev
    ? { ...prev, observed: [...(prev.observed ?? [])], metRequired: [...(prev.metRequired ?? [])] }
    : { observed: [], completedWorkRuns: 0, criteriaFingerprint, metRequired, closedRequired: metRequired, goalHash }
  const closed = new Set(prev?.closedRequired ?? prev?.metRequired ?? metRequired)
  const checked = (criterion: RequirementGoalView['criteria'][number]) => criterion.evidence.map(goalProofIdentity)
    .filter((identity) => record.checkedProofs?.[criterion.id]?.includes(identity))
  const proofs: Record<string, string[]> = Object.fromEntries(Object.entries(prev?.verifiedProofs ?? {}).map(([id, values]) => [id, [...values]]))
  // 旧 sidecar 只有关闭集合：保守记录已有身份，避免升级把同证据恢复当成新进展。
  if (!prev?.verifiedProofs) for (const criterion of goal.criteria) {
    if (closed.has(criterion.id)) proofs[criterion.id] = criterion.evidence.map(goalProofIdentity)
  }
  let changed = !prev
  let progressed = false
  if (prev && prev.goalHash !== goalHash) {
    observation.completedWorkRuns = 0
    observation.resetReason = '目标定义已变化，重新统计长期停滞'
    observation.diagnostic = undefined
    closed.clear()
    progressed = true
    for (const id of Object.keys(proofs)) delete proofs[id]
    changed = true
  } else if (prev && metCriteria.some((criterion) => !closed.has(criterion.id)
    || checked(criterion).some((identity) => !proofs[criterion.id]?.includes(identity)))) {
    observation.completedWorkRuns = 0
    observation.resetReason = '新的必选验收已验证关闭或登记新精确证据，重新统计长期停滞'
    observation.diagnostic = undefined
    progressed = true
    changed = true
  }
  if (prev?.criteriaFingerprint !== criteriaFingerprint || !prev?.closedRequired || !prev?.verifiedProofs) changed = true
  for (const criterion of metCriteria) proofs[criterion.id] = [...new Set([...(proofs[criterion.id] ?? []), ...checked(criterion)])].sort()
  observation.verifiedProofs = proofs
  for (const criterion of metRequired) closed.add(criterion)
  observation.closedRequired = [...closed].sort()
  observation.metRequired = metRequired
  observation.criteriaFingerprint = criteriaFingerprint
  observation.goalHash = goalHash
  const eligible = new Set(settled.map((run) => run.runId))
  observation.observed = observation.observed.filter((runId) => eligible.has(runId))
  const seen = new Set(observation.observed)
  for (const run of settled) {
    if (seen.has(run.runId)) continue
    seen.add(run.runId)
    observation.observed.push(run.runId)
    observation.lastRunId = run.runId
    observation.lastObservedAt = new Date(now).toISOString()
    // 只有成功完成的运行算“完成了工作”；失败/取消只记为已观测，不增加停滞计数。
    if (run.status === 'succeeded') observation.completedWorkRuns += 1
    changed = true
  }
  if (observation.observed.length > OBSERVED_LIMIT) observation.observed = observation.observed.slice(-OBSERVED_LIMIT)
  // 所有必选项已满足（包括重新验证恢复）：历史工作不能制造与 100%/待接受并列的停滞。
  if ((fulfilled(goal) || progressed) && observation.completedWorkRuns !== 0) {
    observation.completedWorkRuns = 0
    if (fulfilled(goal)) observation.resetReason = '全部必选验收已有有效证据，清除长期停滞'
    changed = true
  }
  const diagnostic = observation.completedWorkRuns >= GOAL_OBSERVATION_THRESHOLD
    ? `已连续 ${observation.completedWorkRuns} 个成功完成的工作运行，但没有新的必选验收项闭环。请先核对现有产物、运行证据和未满足项，优先补齐已接近完成的验收；不要仅重复派发同类任务，也不要把部分研究当成无效。`
    : undefined
  if (observation.diagnostic !== diagnostic) {
    observation.diagnostic = diagnostic
    changed = true
  }
  return changed ? { observation, progressed } : undefined
}
