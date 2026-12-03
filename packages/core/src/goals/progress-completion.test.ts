import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, RunState, WorkflowSnapshot } from '../types.js'
import { acceptGoal, goalContext, initializeGoal, readGoalView, recordGoalProgress, reopenGoal } from './service.js'
import { GoalValidationError, GoalVersionConflictError, readGoal } from './store.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const human: Actor = { type: 'human', id: 'alice' }
const agent: Actor = { type: 'agent', role: 'lead', harness: 'mock' }
const snapshot: WorkflowSnapshot = { id: 'flow', title: '交付流程', version: '1', stages: [], nodes: [] }

async function setup(title = '交付可验证结果', description = '目标：交付可验证结果\n\n- [ ] 完成验证\n- [ ] 完成复核'): Promise<{ stores: ProjectStores; requirementId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-progress-'))
  roots.push(root)
  const stores = await initProject(root)
  const created = await stores.workspaces.createRequirement({ title })
  const requirement = await stores.workspaces.updateRequirement(created.id, { description })
  return { stores, requirementId: requirement.id }
}

async function run(stores: ProjectStores, requirementId: string, runId: string, status: RunState['status'] = 'succeeded', args: RunState['args'] = {}): Promise<RunState> {
  const state: RunState = {
    runId, requirementId, workflowId: 'flow', workflowVersion: '1', status,
    startedAt: '2026-11-14T00:00:00.000Z', ...(status === 'running' ? {} : { endedAt: '2026-11-14T00:10:00.000Z' }),
    args, expansions: [], nodes: { dev: { id: 'dev', status: 'succeeded', attempts: 1, outputs: [] } },
  }
  await stores.runs.create(state, snapshot)
  return state
}

async function runForGoal(stores: ProjectStores, requirementId: string, runId: string, status: RunState['status'] = 'succeeded'): Promise<RunState> {
  return run(stores, requirementId, runId, status, { __goal: await goalContext(stores, requirementId) })
}

async function artifact(stores: ProjectStores, requirementId: string, path: string, content: string, producedBy: { runId: string; nodeId: string }): Promise<{ path: string; version: number }> {
  return stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path }, content, kind: 'output', author: agent, producedBy })
}

it('默认进展只登记证据/下一步，pending 不会自动变成 met', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-partial')
  const output = await artifact(stores, requirementId, 'evidence/audit-report.md', '# 审计', { runId: created.runId, nodeId: 'dev' })

  const progressed = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: output.path, version: output.version, note: '限定范围审计证据，不宣称整项完成', nextAction: '继续补齐 AC-1 与 AC-2',
  }, agent)
  expect(progressed.criteria[0]).toMatchObject({ status: 'pending' })
  expect(progressed.criteria[0]?.evidence).toEqual([
    expect.objectContaining({ path: output.path, version: output.version, runId: created.runId, note: '限定范围审计证据，不宣称整项完成' }),
  ])
  expect(progressed.nextAction).toBe('继续补齐 AC-1 与 AC-2')
  expect(progressed.status).toBe('active')
  const view = await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)
  expect(view.completion).toMatchObject({ met: 0, total: 2 })
  expect(view.status).toBe('active')
})

it('complete:true 必须带可核验证据，复用产物/成功运行/当前目标绑定校验后才标记 met', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-ok')
  const output = await artifact(stores, requirementId, 'dist/verified.txt', 'verified', { runId: created.runId, nodeId: 'dev' })

  await expect(recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', complete: true, note: '声称完成但没证据' }, agent))
    .rejects.toThrow(/criterionId、path 和 version/)
  await expect(recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', path: output.path, complete: true }, agent))
    .rejects.toThrow(/criterionId、path 和 version/)

  const failed = await runForGoal(stores, requirementId, 'run-failed', 'failed')
  const failedOutput = await artifact(stores, requirementId, 'dist/failed.txt', 'failed', { runId: failed.runId, nodeId: 'dev' })
  await expect(recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: failedOutput.path, version: failedOutput.version, complete: true,
  }, agent)).rejects.toThrow(/尚未成功完成/)

  // 旧目标运行产出的证据不能借 complete:true 给新目标“完成”整项。
  const stale = await run(stores, requirementId, 'run-stale', 'succeeded', { __goal: { ...(await goalContext(stores, requirementId)), objective: '旧目标' } })
  const staleOutput = await artifact(stores, requirementId, 'dist/stale.txt', 'stale', { runId: stale.runId, nodeId: 'dev' })
  await expect(recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: staleOutput.path, version: staleOutput.version, complete: true,
  }, agent)).rejects.toThrow(/目标与当前目标不一致/)

  const completed = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: output.path, version: output.version, complete: true, note: 'AC-1 整项完成',
  }, agent)
  expect(completed.criteria[0]).toMatchObject({ status: 'met', evidence: [expect.objectContaining({ path: output.path, note: 'AC-1 整项完成' })] })
  expect(completed.criteria[1]).toMatchObject({ status: 'pending' })
  expect(completed.status).toBe('active')

  // 默认进展保留原状态：已完成的项不会被降级，证据继续累积。
  const extra = await artifact(stores, requirementId, 'dist/verified-extra.txt', 'extra', { runId: created.runId, nodeId: 'dev' })
  const stillMet = await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', path: extra.path, version: extra.version }, agent)
  expect(stillMet.criteria[0]).toMatchObject({ status: 'met' })
  expect(stillMet.criteria[0]?.evidence).toHaveLength(2)
})

it('complete:false 用明确 note 把误标项恢复 pending，保留证据、其他项与目标定义', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-complete')
  const ac1Output = await artifact(stores, requirementId, 'dist/ac1.txt', 'ac1', { runId: created.runId, nodeId: 'dev' })
  const ac2Output = await artifact(stores, requirementId, 'dist/ac2.txt', 'ac2', { runId: created.runId, nodeId: 'dev' })
  const first = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: ac1Output.path, version: ac1Output.version, complete: true,
  }, agent)
  const second = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-2', path: ac2Output.path, version: ac2Output.version, complete: true, expectedVersion: first.version,
  }, agent)
  expect(second.status).toBe('awaiting_acceptance')
  const before = (await readGoal(stores, requirementId))!

  const corrected = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', complete: false, note: 'AC-1 只是限定范围审计证据，不能算整项完成', expectedVersion: second.version,
  }, agent)
  const ac1 = corrected.criteria.find((item) => item.id === 'AC-1')!
  expect(ac1).toMatchObject({ status: 'pending', note: 'AC-1 只是限定范围审计证据，不能算整项完成' })
  expect(ac1.evidence).toEqual([expect.objectContaining({ path: ac1Output.path, version: ac1Output.version, runId: created.runId })])
  expect(corrected.criteria.find((item) => item.id === 'AC-2')).toMatchObject({ status: 'met' })
  expect(corrected.objective).toBe(before.objective)
  expect(corrected.criteria.map(({ id, text, required }) => ({ id, text, required })))
    .toEqual(before.criteria.map(({ id, text, required }) => ({ id, text, required })))
  expect(corrected.status).toBe('active')
  const view = await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)
  expect(view.completion).toMatchObject({ met: 1, total: 2 })

  await expect(recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', complete: false }, agent))
    .rejects.toThrow(/明确的 note/)
  await expect(recordGoalProgress(stores, requirementId, { complete: false, note: '没有指定验收项' }, agent))
    .rejects.toThrow(/criterionId/)
})

it('已验收目标不能由 progress 改完成状态，必须先由人 reopen', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-accepted')
  const output = await artifact(stores, requirementId, 'dist/accepted.txt', 'accepted', { runId: created.runId, nodeId: 'dev' })
  const first = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: output.path, version: output.version, complete: true,
  }, agent)
  const second = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-2', path: output.path, version: output.version, complete: true, expectedVersion: first.version,
  }, agent)
  const accepted = await acceptGoal(stores, requirementId, { expectedVersion: second.version }, human)
  expect(accepted.status).toBe('accepted')

  await expect(recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', complete: false, note: 'Agent 试图撤销人工验收', expectedVersion: accepted.version,
  }, agent)).rejects.toBeInstanceOf(GoalValidationError)
  await expect(recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: output.path, version: output.version, complete: true, expectedVersion: accepted.version,
  }, agent)).rejects.toThrow(/先由人撤销验收/)

  const unchanged = (await readGoal(stores, requirementId))!
  expect(unchanged).toMatchObject({ status: 'accepted', version: accepted.version })
  expect(unchanged.criteria.map((item) => item.status)).toEqual(['met', 'met'])
  expect(unchanged.acceptance?.by).toMatchObject({ type: 'human' })

  // 人工 reopen 之后才允许按证据纠正。
  const reopened = await reopenGoal(stores, requirementId, human, unchanged.version)
  expect(reopened.status).toBe('awaiting_acceptance')
  const corrected = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', complete: false, note: '人工 reopen 后按证据纠正', expectedVersion: reopened.version,
  }, agent)
  expect(corrected.criteria[0]).toMatchObject({ status: 'pending' })
  expect(corrected.status).toBe('active')
})

it('乐观版本守卫：过期 expectedVersion 不写入，正确版本才生效', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-version')
  const output = await artifact(stores, requirementId, 'dist/version.txt', 'version', { runId: created.runId, nodeId: 'dev' })
  const completed = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: output.path, version: output.version, complete: true,
  }, agent)

  await expect(recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', complete: false, note: '过期版本纠正', expectedVersion: completed.version - 1,
  }, agent)).rejects.toBeInstanceOf(GoalVersionConflictError)
  const unchanged = (await readGoal(stores, requirementId))!
  expect(unchanged.version).toBe(completed.version)
  expect(unchanged.criteria[0]).toMatchObject({ status: 'met' })

  const corrected = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', complete: false, note: '正确版本纠正', expectedVersion: completed.version,
  }, agent)
  expect(corrected.version).toBe(completed.version + 1)
  expect(corrected.criteria[0]).toMatchObject({ status: 'pending' })
})
