import type { Requirement, RequirementStatus, RunState } from '../types.js'
import type { RequirementGoalView } from '../goals/types.js'
import { requirementStatus } from '../goals/service.js'

export type RunRole = 'primary' | 'subflow' | 'btw'

export interface PrimaryWorkflowResolution {
  primaryWorkflowId?: string
  primaryRun?: RunState
  latestSubflowRun?: RunState
  pipelineRuns: RunState[]
}

const byStartAsc = (a: RunState, b: RunState) =>
  Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId)

/** Lead 回合、临时任务与显式 btw 会话均归入 BTW，不占据主流程进度。 */
export function isBtwRun(run: Pick<RunState, 'kind' | 'workflowId' | 'role'>): boolean {
  return run.role === 'btw' || run.kind === 'task' || run.workflowId === 'lead' || run.workflowId.startsWith('task:')
}

/** 根据需求的主 workflow / 主运行绑定，将每次运行归类为主流程 / 子流程 / BTW 会话。 */
export function classifyRunRole(
  run: Pick<RunState, 'runId' | 'kind' | 'workflowId' | 'role'>,
  primaryWorkflowId?: string,
  primaryRunId?: string,
): RunRole {
  if (isBtwRun(run)) return 'btw'
  if (run.role === 'subflow') return 'subflow'
  if (primaryRunId && run.runId === primaryRunId) return 'primary'
  if (primaryWorkflowId) return run.workflowId === primaryWorkflowId ? 'primary' : 'subflow'
  return 'primary'
}

/**
 * 解析一个需求的唯一主 workflow 与当前主运行：
 * 1. 优先用需求上显式指定的 primaryRunId / primaryWorkflowId；
 * 2. 其次用目标里确认的 primaryWorkflowId；
 * 3. 再其次用显式标为 primary 或最早启动的流水线运行所属 workflow；
 * 这样后续插跑的子 workflow（如单用例补跑）永远不会把主流程阶段条顶掉。
 */
export function resolvePrimaryWorkflow(
  requirement: Pick<Requirement, 'primaryWorkflowId' | 'primaryRunId'> | undefined,
  runs: RunState[],
  goalPrimaryWorkflowId?: string,
): PrimaryWorkflowResolution {
  const pipelineRuns = runs.filter((run) => !isBtwRun(run)).sort(byStartAsc)
  const pinnedRun = requirement?.primaryRunId
    ? pipelineRuns.find((run) => run.runId === requirement.primaryRunId)
    : undefined
  const explicitPrimary = pipelineRuns.find((run) => run.role === 'primary')
  const primaryWorkflowId =
    requirement?.primaryWorkflowId
    ?? pinnedRun?.workflowId
    ?? goalPrimaryWorkflowId
    ?? explicitPrimary?.workflowId
    ?? pipelineRuns[0]?.workflowId

  let primaryRun: RunState | undefined
  if (pinnedRun && (!requirement?.primaryWorkflowId || pinnedRun.workflowId === requirement.primaryWorkflowId)) {
    primaryRun = pinnedRun
  } else if (primaryWorkflowId) {
    primaryRun = pipelineRuns
      .filter((run) => run.workflowId === primaryWorkflowId && run.role !== 'subflow')
      .at(-1)
  }

  const latestSubflowRun = pipelineRuns
    .filter((run) => run.runId !== primaryRun?.runId && classifyRunRole(run, primaryWorkflowId, primaryRun?.runId) === 'subflow')
    .at(-1)

  return { primaryWorkflowId, primaryRun, latestSubflowRun, pipelineRuns }
}

/**
 * 需求生命周期终态：
 * - 归档保持 archived；
 * - 主流程正常跑完终态（derivedStatus === 'delivered'）且并非早于当前目标修改前的历史运行，即代表需求结束（除非目标被显式阻塞）；
 * - 若人在历史主运行结束后新设/修改了目标，旧运行不自动覆盖新目标，保持现有 goal / legacy 语义。
 */
export function resolvePrimaryLifecycleStatus(
  itemStatus: RequirementStatus,
  derivedStatus: RequirementStatus,
  goal: RequirementGoalView,
  primaryRun?: Pick<RunState, 'startedAt' | 'endedAt'>,
): RequirementStatus {
  if (itemStatus === 'archived') return 'archived'
  if (derivedStatus === 'delivered' && goal.status !== 'blocked') {
    if (goal.legacy) return 'delivered'
    const runAt = Date.parse(primaryRun?.endedAt ?? primaryRun?.startedAt ?? '')
    const goalAt = Date.parse(goal.updatedAt ?? goal.createdAt ?? '')
    if (!Number.isFinite(goalAt) || (Number.isFinite(runAt) && runAt >= goalAt)) {
      return 'delivered'
    }
  }
  return goal.legacy ? derivedStatus : requirementStatus(goal, derivedStatus)
}
