import { join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { RunState, WorkflowSnapshot } from '../types.js'
import { requirementLifecycle } from '../insights/lifecycle.js'
import { assertRequirementId } from '../store/paths.js'
import { withFileLock } from '../store/file-lock.js'

export const requirementLock = (stores: ProjectStores, id: string): string => join(stores.meshonalDir, 'runs', `.requirement-${assertRequirementId(id)}`)

export async function updateRequirement(stores: ProjectStores, state: RunState, snapshot?: WorkflowSnapshot): Promise<void> {
  await withFileLock(requirementLock(stores, state.requirementId), async () => {
    const requirement = await stores.workspaces.getRequirement(state.requirementId)
    if (!requirement || requirement.status === 'archived') return
    const { primary: { primaryWorkflowId, primaryRun }, snapshot: workflow, stage, status } = await requirementLifecycle(stores, requirement, { live: { run: state, snapshot } })
    // 只有需求的主流程运行可以驱动需求阶段与终态；子流程或 BTW 临时会话不覆盖主线状态。
    if (primaryRun?.runId !== state.runId) return
    if (!workflow) throw new Error(`运行缺少 workflow 快照：${state.runId}`)
    await stores.workspaces.updateRequirement(state.requirementId, {
      stage,
      status,
      ...(requirement.primaryWorkflowId ? {} : primaryWorkflowId ? { primaryWorkflowId } : {}),
    })
  })
}
