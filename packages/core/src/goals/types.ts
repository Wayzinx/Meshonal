import type { ArtifactListItem, RequirementOutcome, RequirementSummary, RunSummary, StageProgress } from '../api.js'
import type { Actor, RequirementId, Timestamp } from '../types.js'
import type { GoalDriveView } from './drive.js'

/**
 * 需求目标（docs/design 需求目标与流程治理）：跟着需求走，不跟着某次运行或某个 workflow 走。
 * 这些是协议之外的伴随类型，由 server/web 的组合响应扩展 RequirementSummary，不改 packages/core/src/api.ts。
 */
export type GoalCriterionStatus = 'pending' | 'met' | 'unmet'
export type GoalStatus = 'active' | 'blocked' | 'awaiting_acceptance' | 'accepted'

export interface GoalEvidence {
  path: string
  version: number
  /** 与产物版本登记一致的 sha256；防止用旧版本或同名文件冒充。 */
  sha256: string
  runId?: string
  at: Timestamp
  by: Actor
  note?: string
}

export interface GoalCriterion {
  id: string
  text: string
  required: boolean
  status: GoalCriterionStatus
  evidence: GoalEvidence[]
  note?: string
  updatedAt?: Timestamp
}

export interface GoalWorkflowSelection {
  workflowId: string
  source: 'human' | 'default'
  /** 人明确选过才为 true；默认流程只是可用，不代表人确认过。 */
  confirmed: boolean
  selectedBy?: Actor
  selectedAt?: Timestamp
}

export interface GoalAcceptance {
  by: Actor
  at: Timestamp
  note?: string
  /** 接受时的目标版本；任何目标变更都会让旧接受失效。 */
  version: number
  criteriaHash: string
  /** 没有有效证据、由验收人担保通过的必选项 id；原因写在 note。 */
  waived?: string[]
}

export interface RequirementGoal {
  requirementId: RequirementId
  version: number
  objective: string
  criteria: GoalCriterion[]
  status: GoalStatus
  blocker?: string
  nextAction?: string
  primaryWorkflow?: GoalWorkflowSelection
  acceptance?: GoalAcceptance
  source: 'initialized' | 'human' | 'legacy'
  createdAt: Timestamp
  updatedAt: Timestamp
  /** 目标文案或验收项最近一次改动的时间；登记证据、更新下一步不算。旧文件没有时用 updatedAt。 */
  definedAt?: Timestamp
  /** 人最近一次动这份目标的时间（改内容、登记证据）；Lead 自己记的进展不算。持续推进靠它判断要不要再叫 Lead。 */
  humanAt?: Timestamp
}

export interface GoalCompletion {
  met: number
  total: number
  percent: number
}

/** 读模型：legacy 表示还没有目标文件，只能展示目标与未确认的验收，不伪造进度。 */
export interface RequirementGoalView extends RequirementGoal {
  legacy: boolean
  /** legacy 时从需求描述里解析出的验收项草稿；还没有人确认过，不计入完成度。 */
  draft?: Array<Pick<GoalCriterion, 'id' | 'text' | 'required'>>
  completion: GoalCompletion
  awaitingAcceptance: boolean
  evidenceIssues: string[]
  humanConfirmedPrimary: boolean
  /** 持续推进控制与最近调度状态；没有 sidecar 的历史目标为未开启。 */
  drive: GoalDriveView
}

export interface RequirementSummaryWithGoal extends RequirementSummary {
  goal: RequirementGoalView
  outcome: RequirementOutcome
  /** stages 仍是最近一次流水线运行的阶段；要展示"整体进度"时必须用 goal，不能拿它当需求完成度。 */
  recentWorkflowStages: StageProgress[]
}

export interface RequirementDetailWithGoal extends RequirementSummaryWithGoal {
  artifacts: ArtifactListItem[]
  runs: RunSummary[]
}

export interface GoalUpdateInput {
  objective?: string
  criteria?: Array<{ id?: string; text: string; required?: boolean }>
  blocker?: string | null
  nextAction?: string | null
  /** 人明确指定的主流程；null 表示清除。 */
  primaryWorkflow?: string | null
  expectedVersion?: number
}

export interface GoalEvidenceInput {
  criterionId: string
  path: string
  version: number
  runId?: string
  note?: string
  expectedVersion?: number
}

export interface GoalAcceptInput {
  note?: string
  /** 0 表示目标还没建立：按需求描述建立并验收。 */
  expectedVersion?: number
  criteriaHash?: string
  /** 没有证据也由本人担保通过的必选项 id，必须逐项列出，并在 note 里写原因。 */
  waive?: string[]
}

/**
 * Lead 的受控进展登记：只允许补证据和更新下一步，不能改目标/验收项/阻塞，也不能接受交付。
 * 证据字段与 GoalEvidenceInput 一致；不传证据时只更新 nextAction。
 * complete 是显式完成声明：缺省只登记证据/下一步并保留验收项原状态；
 * true 必须带 criterionId + path/version，声明该证据满足整项；false 必须带 criterionId + note，把该项恢复 pending。
 */
export interface GoalProgressInput {
  criterionId?: string
  path?: string
  version?: number
  runId?: string
  note?: string
  nextAction?: string | null
  complete?: boolean
  expectedVersion?: number
}

export interface GoalCheckpoint {
  requirementId: RequirementId
  runId: string
  runKind: 'workflow' | 'task' | 'lead'
  runStatus: string
  /** 运行的结束时间：重试/恢复会沿用 runId 但产生新的终态，去重要靠它区分。 */
  runEndedAt?: Timestamp
  goalVersion: number
  goalStatus: GoalStatus
  at: Timestamp
  met: string[]
  unmet: string[]
  nextAction?: string
  blocker?: string
}

/** 注入 Lead 提示词和运行参数的紧凑目标上下文。 */
export interface GoalContext {
  requirementId: RequirementId
  /** 当前目标版本；Agent 登记证据/下一步时要带它做乐观并发校验。 */
  version: number
  objective: string
  status: GoalStatus
  criteria: Array<{
    id: string
    text: string
    required: boolean
    status: GoalCriterionStatus
    /** 只带定位信息，便于 Agent 判断已有证据；完整证据仍以 goal.read 为准。 */
    evidence: Array<{ path: string; version: number; runId?: string }>
  }>
  blocker?: string
  nextAction?: string
  primaryWorkflow?: GoalWorkflowSelection
  acceptance?: GoalAcceptance
  legacy: boolean
}
