import type { ProjectStores } from '../interfaces.js'
import type { RunState } from '../types.js'
import { appendCheckpoint } from './store.js'
import { completionOf, readGoalView } from './service.js'
import type { GoalCheckpoint } from './types.js'

/** 每个需求每小时最多自动续跑的次数；从检查点推导，进程重启不会重置。 */
const CONTINUATIONS_PER_HOUR = 3

export interface FollowUpOptions {
  /** 默认读 config.lead.autoContinue；显式传 false 可关闭。 */
  autoContinue?: boolean
  /** 有待批准的流程新建提案时不自动续跑（由调用方接入管家存储）。 */
  pendingProposal?: () => Promise<boolean>
}

export interface FollowUpResult {
  checkpoint: GoalCheckpoint
  recorded: boolean
  autoContinue: boolean
}

/** Lead 运行同时带 kind:'task' 和 workflowId:'lead'，必须先判 lead，否则自动续跑会在 Lead 回合上递归。 */
const runKind = (run: RunState): GoalCheckpoint['runKind'] =>
  run.workflowId === 'lead' ? 'lead' : run.kind === 'task' || run.workflowId.startsWith('task:') ? 'task' : 'workflow'

/**
 * 运行/任务结束后的目标核对：落一份按终态去重的检查点，并在群里说明目标完成度与下一步。
 * 纯 Lead 回复只记录检查点，不触发自动续跑，也不能完成目标。
 */
export async function recordRunFinished(stores: ProjectStores, run: RunState, options: FollowUpOptions = {}): Promise<FollowUpResult> {
  const requirement = await stores.workspaces.getRequirement(run.requirementId)
  const goal = requirement ? await readGoalView(stores, requirement) : undefined
  const criteria = goal?.criteria ?? []
  const completion = completionOf(criteria)
  const met = criteria.filter((item) => item.status === 'met' && item.evidence.length > 0).map((item) => item.id)
  const unmet = criteria.filter((item) => !(item.status === 'met' && item.evidence.length > 0)).map((item) => item.id)
  const kind = runKind(run)
  const checkpoint: GoalCheckpoint = {
    requirementId: run.requirementId,
    runId: run.runId,
    runKind: kind,
    runStatus: run.status,
    ...(run.endedAt ? { runEndedAt: run.endedAt } : {}),
    goalVersion: goal?.version ?? 0,
    goalStatus: goal?.status ?? 'active',
    at: new Date().toISOString(),
    met,
    unmet,
    ...(goal?.nextAction ? { nextAction: goal.nextAction } : {}),
    ...(goal?.blocker ? { blocker: goal.blocker } : {}),
  }
  const enabled = options.autoContinue ?? (stores.config.lead as { autoContinue?: boolean } | undefined)?.autoContinue === true
  let eligible = enabled && kind !== 'lead' && run.status === 'succeeded' && Boolean(goal) && !goal!.legacy && goal!.status === 'active'
  if (eligible) {
    // 旧运行已经耗尽预算时不要借自动续跑再开一轮；人明确处理后再继续。
    const exhausted = await stores.events.read(run.runId, { types: ['budget.exhausted'] })
    if (exhausted.length) eligible = false
  }
  if (eligible && (await stores.attention.list({ pending: true, requirementId: run.requirementId })).length) eligible = false
  if (eligible && options.pendingProposal && await options.pendingProposal()) eligible = false
  const { recorded, autoContinue } = await appendCheckpoint(stores, checkpoint, eligible ? (rows) => {
    const cutoff = Date.now() - 3_600_000
    return rows.filter((row) => row.autoContinue === true && Date.parse(row.at) >= cutoff).length < CONTINUATIONS_PER_HOUR
  } : undefined)
  if (recorded && kind !== 'lead') {
    const progress = completion.total ? `${completion.met}/${completion.total} 项必选验收已完成` : '还没有验收清单'
    const gap = checkpoint.blocker ? `；阻塞：${checkpoint.blocker}` : checkpoint.nextAction ? `；下一步：${checkpoint.nextAction}` : ''
    await stores.chat.post(run.requirementId, {
      author: { type: 'system', id: 'lead' },
      kind: 'progress',
      text: `目标核对（${run.runId} ${run.status}）：${progress}${gap}`,
      refs: { runId: run.runId },
    })
  }
  return { checkpoint, recorded, autoContinue }
}
