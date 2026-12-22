import type { ReleaseDecision, RequirementFlow, RequirementOutcome } from '../api.js'
import type { RequirementGoalView } from '../goals/types.js'
import type { ProjectStores } from '../interfaces.js'
import type { Requirement, RequirementStatus, RunState, WorkflowSnapshot } from '../types.js'
import { readGoalView } from '../goals/service.js'
import { runLiveness } from '../engine/lease.js'
import { loadRunGraph } from '../store/run-graph.js'
import { stuckNode } from './current-node.js'
import { buildRunGraph } from './graph.js'
import { hasExplicitCriteria } from './outcome.js'
import { resolvePrimaryWorkflow, type PrimaryWorkflowResolution } from './primary-workflow.js'
import { releaseDecision } from './release.js'
import { deriveRequirementState, type DerivedRequirementState } from './requirement.js'

export interface RequirementLifecycle {
  status: RequirementStatus
  stage?: string
  outcome: RequirementOutcome
  goal: RequirementGoalView
  runs: RunState[]
  primary: PrimaryWorkflowResolution
  snapshot?: WorkflowSnapshot
}

export interface LifecycleInput {
  persisted: RequirementStatus
  goal: RequirementGoalView
  /** 目标里或需求描述里写了明确的验收标准。 */
  hasCriteria: boolean
  derived?: DerivedRequirementState
  release?: ReleaseDecision
  primaryRun?: Pick<RunState, 'startedAt' | 'endedAt'>
}

/**
 * 交付必须有人点头：验收通过；或者没写验收标准时，由最终阶段的人工签字代替。
 * 流程跑完只说明跑完了。准出结论是"不准出"时，签字也不能当成交付——人可能只是同意按这个结论出报告。
 */
export function resolveRequirementStatus({ persisted, goal, hasCriteria, derived, release, primaryRun }: LifecycleInput): RequirementStatus {
  if (persisted === 'archived') return 'archived'
  if (goal.status === 'accepted') return 'delivered'
  // 没有目标文件时，视图里的 blocked 只是上次存下来的状态，不能拿它当结论，否则重跑成功也一直阻塞
  if (goal.status === 'blocked' && !goal.legacy) return 'blocked'
  if (goal.legacy && persisted === 'delivered' && release?.verdict !== 'blocked' && (!derived || derived.finished)) return 'delivered' // 建立目标之前就已经记为交付的历史需求，不因为升级变回待验收
  if (derived?.finished && derived.signedOff && !hasCriteria && release?.verdict !== 'blocked' && !redefinedAfter(goal, primaryRun)) return 'delivered'
  const base = derived?.status ?? persisted
  if (goal.legacy) return base === 'delivered' ? 'active' : base
  // 有目标的需求：运行失败可以自主修复，不把需求钉死在 blocked（卡住由 outcome.flow 表达）；明确暂不启动的保持 draft
  return base === 'draft' && !goal.drive.enabled ? 'draft' : 'active'
}

/** 目标在这次运行结束之后改过：旧运行上的签字不能替新目标说话。 */
function redefinedAfter(goal: RequirementGoalView, run: LifecycleInput['primaryRun']): boolean {
  if (goal.legacy) return false
  const ended = Date.parse(run?.endedAt ?? run?.startedAt ?? ''), defined = Date.parse(goal.definedAt ?? goal.updatedAt)
  return Number.isFinite(defined) && !(ended >= defined)
}

async function flowOf(stores: ProjectStores, run: RunState | undefined, derived: DerivedRequirementState | undefined): Promise<RequirementFlow> {
  if (!run) return 'none'
  if (run.status === 'succeeded') return 'finished'
  if (derived?.status === 'blocked' || run.status === 'failed' || run.status === 'cancelled') return 'blocked'
  // 有节点在等人时先报等人：回答之后引擎会自己恢复，不需要人再去点"继续"
  if (run.status === 'waiting_human' || Object.values(run.nodes).some((node) => node.status === 'waiting_human')) return 'waiting'
  return await runLiveness(stores, run.runId, run) === 'interrupted' ? 'interrupted' : 'running'
}

function acceptanceOf(goal: RequirementGoalView): RequirementOutcome['acceptance'] {
  const { met, total } = goal.legacy ? { met: 0, total: goal.draft?.length ?? 0 } : goal.completion
  if (goal.status === 'accepted' && goal.acceptance) {
    const { by, at, waived } = goal.acceptance
    return { status: 'accepted', met, total, ...(waived?.length ? { waived: waived.length } : {}), ...(by.type === 'human' ? { by: by.id } : {}), at }
  }
  if (!goal.legacy && !hasExplicitCriteria(goal)) return { status: 'none', met: 0, total: 0 }
  return total ? { status: met === total ? 'ready' : 'pending', met, total } : { status: 'none', met: 0, total: 0 }
}

export interface LifecycleKnown {
  runs?: RunState[]
  goal?: RequirementGoalView
  /** 引擎正在落盘的那次运行：状态比存储里的新，用它顶替同一个 runId。 */
  live?: { run: RunState; snapshot?: WorkflowSnapshot }
}

/** 需求状态的唯一入口：读模型、引擎落盘、管家、命令行都走这里，不再各自推导。 */
export async function requirementLifecycle(stores: ProjectStores, requirement: Requirement, known: LifecycleKnown = {}): Promise<RequirementLifecycle> {
  const [listed, goal] = await Promise.all([known.runs ?? stores.runs.list({ requirementId: requirement.id }), known.goal ?? readGoalView(stores, requirement)])
  const live = known.live
  const runs = live ? [...listed.filter((run) => run.runId !== live.run.runId), live.run] : listed
  const primary = resolvePrimaryWorkflow(requirement, runs, goal.primaryWorkflow?.workflowId)
  const run = primary.primaryRun
  const snapshot = run && (live?.run.runId === run.runId && live.snapshot || await stores.runs.getWorkflow(run.runId))
  const derived = run && snapshot ? deriveRequirementState(snapshot, run) : undefined
  // 没跑完就没有准出可言：不为进行中的需求去翻产物清单
  const release = run && snapshot && ['succeeded', 'failed'].includes(run.status) ? await releaseDecision(stores, requirement.id, run, snapshot) : undefined
  const flow = await flowOf(stores, run, derived)
  const stuck = run && snapshot && ['blocked', 'interrupted'].includes(flow) ? stuckNode(run, buildRunGraph(snapshot, run, await loadRunGraph(stores, run.runId)), flow) : undefined
  const hasCriteria = goal.legacy ? Boolean(goal.draft?.length) : hasExplicitCriteria(goal)
  return {
    status: resolveRequirementStatus({ persisted: requirement.status, goal, hasCriteria, derived, release, primaryRun: run }),
    stage: derived?.stage ?? requirement.stage,
    outcome: { flow, ...(stuck ? { stuck } : {}), acceptance: acceptanceOf(goal), ...(release ? { release } : {}) },
    goal, runs, primary, ...(snapshot ? { snapshot } : {}),
  }
}
