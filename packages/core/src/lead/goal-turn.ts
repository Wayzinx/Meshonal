import { runLiveness } from '../engine/lease.js'
import { readGoalDrive } from '../goals/drive.js'
import type { GoalDriverTickInput } from '../goals/driver.js'
import { goalDefinitionHash, readGoalView } from '../goals/service.js'
import type { ProjectStores } from '../interfaces.js'
import { hasPendingRequirementProposal } from '../steward/proposal-guard.js'
import type { LeadAction } from '../types.js'

export const startsWork = (action: LeadAction): boolean => ['start_run', 'dispatch_task', 'resume_run', 'retry_run'].includes(action.type)

export async function goalTurnBlocker(stores: ProjectStores, id: string, input: GoalDriverTickInput, action?: LeadAction): Promise<string | undefined> {
  const drive = await readGoalDrive(stores, id)
  if (!drive?.enabled || drive.phase === 'paused' || drive.phase === 'stopped') return '持续推进未开启或已停止'
  if (input.drive && drive.version !== input.drive.version) return '持续推进控制已变化'
  const requirement = await stores.workspaces.getRequirement(id)
  if (!requirement || requirement.status === 'archived') return '需求不存在或已归档'
  const goal = await readGoalView(stores, requirement)
  if (goal.legacy || goal.status !== 'active') return `目标不再处于可推进状态：${goal.status}`
  if (input.definitionHash && input.definitionHash !== goalDefinitionHash(goal)) return '目标定义已变化，请重新规划'
  if (action?.type === 'resume_run' || action?.type === 'retry_run') {
    const target = await stores.runs.get(action.runId)
    if (!target || target.requirementId !== id || target.status === 'cancelled') return '运行已取消、不存在或属于其他需求'
  }
  const pending = (await stores.attention.list({ requirementId: id, pending: true })).find((item) => item.kind !== 'assumption')
  if (pending) return `等待人工处理：${pending.ask}`
  if (await hasPendingRequirementProposal(stores, id)) return '有依赖当前需求的提案等待人工批准'
  const runs = await stores.runs.list({ requirementId: id })
  for (const run of runs) {
    if (run.status === 'running' && await runLiveness(stores, run.runId, run) === 'active') return `运行 ${run.runId} 正在执行`
  }
  const latest = runs.filter((run) => run.workflowId !== 'lead' && run.status !== 'running').at(-1)
  if (latest) {
    const exhausted = (await stores.events.read(latest.runId, { types: ['budget.exhausted'] })).at(-1)
    if (exhausted && !(await stores.events.read(latest.runId, { types: ['human.answered'], afterSeq: exhausted.seq })).length) return '运行预算已耗尽，等待人工决策'
  }
}
