import type { GoalAcceptInput, GoalDriveAction, GoalEvidenceInput, GoalUpdateInput, RequirementGoalView } from '@meshonal/core'

/**
 * 需求目标与验收的写操作（docs/design/48 §2）；读视图随需求详情一起返回（detail.goal）。
 * 都带 expectedVersion：别人刚改过时服务端返回 409，界面重新取数后再让人确认。
 */
export interface GoalSource {
  updateGoal(id: string, body: GoalUpdateInput): Promise<RequirementGoalView>
  addGoalEvidence(id: string, body: GoalEvidenceInput): Promise<RequirementGoalView>
  /** 接受交付：没有证据的必选项要逐项放进 waive，并在 note 写明原因。 */
  acceptGoal(id: string, body: GoalAcceptInput): Promise<RequirementGoalView>
  reopenGoal(id: string, expectedVersion?: number): Promise<RequirementGoalView>
  setGoalDrive(id: string, action: GoalDriveAction): Promise<RequirementGoalView>
}
