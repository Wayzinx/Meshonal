import type { Proposal } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import { requirementProposals } from '../steward/proposal-guard.js'
import type { RunState } from '../types.js'
import type { GoalDriveNews, GoalDriveRecord } from './drive.js'
import type { RequirementGoalView } from './types.js'

const RUN_END: Partial<Record<RunState['status'], string>> = { succeeded: '跑完了', failed: '失败了', cancelled: '被取消了' }
const PROPOSAL_END: Partial<Record<Proposal['status'], string>> = { applied: '已批准', rejected: '没有通过', failed: '没能应用', stale: '已过期', reverted: '已撤销' }
/** 一次最多说几条：再多 Lead 也是去看现状，不靠这句话。 */
const MAX_ITEMS = 4

/** Lead 回合也是一次运行；它自己说完话不算新进展。 */
export const isLeadRun = (run: RunState): boolean => run.workflowId === 'lead'

/**
 * 上一回合之后的新进展（docs/design/49 §7）。没有就不叫 Lead：它看到的还是同一份现状，再问一遍只会空耗。
 * 调用方先等在跑的运行结束，所以这里状态还是 running 的就是中断了。
 */
export async function goalNews(stores: ProjectStores, record: GoalDriveRecord, goal: RequirementGoalView, runs: RunState[]): Promise<GoalDriveNews | undefined> {
  const since = record.seen?.at ?? record.lastActionAt
  if (!since) return record.news ?? { text: '第一次核对目标', byHuman: true }
  const later = (at?: string) => Boolean(at && at > since)
  const items: GoalDriveNews[] = record.news ? [record.news] : []
  if (later(goal.humanAt)) items.push({ text: '有人改了目标、验收标准或证据', byHuman: true })
  for (const item of await stores.attention.list({ requirementId: record.requirementId })) {
    if (later(item.answeredAt)) items.push({ text: `待办已处理：${item.ask}`, byHuman: item.answeredBy?.type === 'human' })
  }
  for (const { title, status, decidedAt } of await requirementProposals(stores, record.requirementId)) {
    if (later(decidedAt)) items.push({ text: `提案「${title}」${PROPOSAL_END[status] ?? '有结论了'}`, byHuman: true })
  }
  for (const run of runs) {
    if (isLeadRun(run)) continue
    if (run.status !== 'running') { if (later(run.endedAt)) items.push({ text: `运行 ${run.runId} ${RUN_END[run.status] ?? '停下了'}` }) }
    else if (!record.seen?.interrupted?.includes(run.runId)) items.push({ text: `运行 ${run.runId} 中断了` })
  }
  if (!items.length) return undefined
  return { text: items.slice(-MAX_ITEMS).map(({ text }) => text).join('；'), ...(items.some(({ byHuman }) => byHuman) ? { byHuman: true } : {}) }
}
