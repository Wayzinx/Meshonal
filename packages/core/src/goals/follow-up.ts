import type { ProjectStores } from '../interfaces.js'
import type { RunState } from '../types.js'
import { readGoalView } from './service.js'
import { appendCheckpoint } from './store.js'
import type { GoalCheckpoint } from './types.js'

/** 持续推进的一回合跑完，记下这时目标完成到哪；同一个终态重放不重复记。 */
export async function recordRunFinished(stores: ProjectStores, run: RunState): Promise<{ checkpoint: GoalCheckpoint; recorded: boolean }> {
  const requirement = await stores.workspaces.getRequirement(run.requirementId)
  const goal = requirement ? await readGoalView(stores, requirement) : undefined
  const criteria = goal?.criteria ?? []
  const proven = new Set(criteria.filter((item) => item.status === 'met' && item.evidence.length > 0).map((item) => item.id))
  const checkpoint: GoalCheckpoint = {
    requirementId: run.requirementId,
    runId: run.runId,
    // Lead 运行同时带 kind:'task' 和 workflowId:'lead'，要先判 lead
    runKind: run.workflowId === 'lead' ? 'lead' : run.kind === 'task' || run.workflowId.startsWith('task:') ? 'task' : 'workflow',
    runStatus: run.status,
    ...(run.endedAt ? { runEndedAt: run.endedAt } : {}),
    goalVersion: goal?.version ?? 0,
    goalStatus: goal?.status ?? 'active',
    at: new Date().toISOString(),
    met: [...proven],
    unmet: criteria.filter((item) => !proven.has(item.id)).map((item) => item.id),
    ...(goal?.nextAction ? { nextAction: goal.nextAction } : {}),
    ...(goal?.blocker ? { blocker: goal.blocker } : {}),
  }
  return { checkpoint, recorded: await appendCheckpoint(stores, checkpoint) }
}
