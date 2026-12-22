import { requirementLifecycle, type ProjectStores, type Requirement, type RequirementOutcome, type RunState } from '@meshonal/core'

export function latestRun(runs: RunState[], requirementId: string): RunState | undefined {
  return runs.filter((run) => run.requirementId === requirementId)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId)).at(-1)
}

/** 与网页同一口径：状态看主流程、验收和准出，不看"最近一次运行"——那可能只是 Lead 的一个回合。 */
export async function requirementState(stores: ProjectStores, requirement: Requirement): Promise<{ requirement: Requirement & { outcome: RequirementOutcome }; primaryRun?: RunState }> {
  const { status, stage, outcome, primary } = await requirementLifecycle(stores, requirement)
  return { requirement: { ...requirement, status, stage, outcome }, primaryRun: primary.primaryRun }
}
