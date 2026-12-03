import { createLegacyGoalDriver, readGoalDriveState, setLegacyGoalDriveEnabled } from './index.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initProject, openProject } from '../store/project.js'
import { withdrawArtifact } from '../store/fs-workspace.js'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, RunState, WorkflowSnapshot } from '../types.js'
import { goalContext, initializeGoal, readGoalView, requirementStatus, resumeGoalDriveIfIncomplete, syncRequirementStatus, updateGoal } from './service.js'
import { checkEvidence, acceptGoal, recordGoalProgress } from './service.js'
import { createGoalDrive, enableGoalDrive, pauseGoalDrive, readGoalDrive } from './drive.js'
import { GoalValidationError, GoalVersionConflictError } from './store.js'
import { listCheckpoints, readGoal } from './store.js'
import { recordRunFinished } from './follow-up.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const human: Actor = { type: 'human', id: 'alice' }
const agent: Actor = { type: 'agent', role: 'dev', harness: 'mock' }
const snapshot: WorkflowSnapshot = { id: 'flow', title: '交付流程', version: '1', stages: [], nodes: [] }

async function setup(title = '交付离线可玩战斗', description = '目标：交付离线可玩战斗\n\n- [ ] 客户端可启动\n- [ ] 战斗可复现'): Promise<{ root: string; stores: ProjectStores; requirementId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-goals-'))
  roots.push(root)
  const stores = await initProject(root)
  const created = await stores.workspaces.createRequirement({ title })
  const requirement = await stores.workspaces.updateRequirement(created.id, { description })
  return { root, stores, requirementId: requirement.id }
}

async function run(stores: ProjectStores, requirementId: string, runId: string, status: RunState['status'] = 'succeeded', kind?: RunState['kind'], args: RunState['args'] = {}): Promise<RunState> {
  const state: RunState = {
    runId, requirementId, workflowId: kind === 'task' ? 'task:dev' : 'flow', workflowVersion: '1', status,
    startedAt: '2026-11-14T00:00:00.000Z', ...(status === 'running' ? {} : { endedAt: '2026-11-14T00:10:00.000Z' }),
    args, expansions: [], nodes: { dev: { id: 'dev', status: 'succeeded', attempts: 1, outputs: [] } }, ...(kind ? { kind } : {}),
  }
  await stores.runs.create(state, snapshot)
  return state
}

/** Agent 证据必须来自绑定当前目标的运行；测试夹具按生产语义写 __goal，而不是放宽校验。 */
async function runForGoal(stores: ProjectStores, requirementId: string, runId: string, status: RunState['status'] = 'succeeded', kind?: RunState['kind'], extraArgs: RunState['args'] = {}): Promise<RunState> {
  return run(stores, requirementId, runId, status, kind, { __goal: await goalContext(stores, requirementId), ...extraArgs })
}

async function artifact(stores: ProjectStores, requirementId: string, path: string, content: string, producedBy?: { runId: string; nodeId: string }): Promise<{ path: string; version: number }> {
  return stores.workspaces.writeArtifact({
    ref: { workspace: requirementId, path }, content, kind: 'output', author: agent,
    ...(producedBy ? { producedBy } : {}),
  })
}

it('首次建立目标：legacy 视图 version=0，expectedVersion=0 在同一把锁里原子建立 v1', async () => {
  const { stores, requirementId } = await setup()
  const requirement = (await stores.workspaces.getRequirement(requirementId))!
  const legacy = await readGoalView(stores, requirement)
  expect(legacy).toMatchObject({ legacy: true, version: 0, completion: { met: 0, total: 0 } })
  expect(await readGoal(stores, requirementId)).toBeUndefined()

  const goal = await updateGoal(stores, requirementId, {
    objective: '交付离线可玩战斗', criteria: [{ text: '客户端可启动' }, { text: '战斗可复现' }], expectedVersion: 0,
  }, human)
  expect(goal).toMatchObject({ version: 1, source: 'initialized', status: 'active' })
  expect(goal.criteria.map((item) => item.id)).toEqual(['AC-1', 'AC-2'])

  // 已经建立后再拿 0 当"期望不存在"必须冲突，不能覆盖别人刚建的目标。
  await expect(updateGoal(stores, requirementId, { objective: '换目标', expectedVersion: 0 }, human))
    .rejects.toBeInstanceOf(GoalVersionConflictError)
})

it('改目标会清空所有旧证据与验收；重复 id 和旧目标证据都不能带进新目标', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-1')
  const output = await artifact(stores, requirementId, 'dist/game.exe', 'binary', { runId: created.runId, nodeId: 'dev' })
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-2', path: output.path, version: output.version }, agent)
  const accepted = await acceptGoal(stores, requirementId, { expectedVersion: checked.version }, human)
  expect(accepted.status).toBe('accepted')

  const changed = await updateGoal(stores, requirementId, { objective: '改成交付联机战斗', expectedVersion: accepted.version }, human)
  expect(changed.objective).toBe('改成交付联机战斗')
  expect(changed.acceptance).toBeUndefined()
  expect(changed.criteria.every((item) => item.status === 'pending' && item.evidence.length === 0)).toBe(true)

  await expect(updateGoal(stores, requirementId, {
    criteria: [{ id: 'AC-1', text: '重复' }, { id: 'AC-1', text: '还是重复' }], expectedVersion: changed.version,
  }, human)).rejects.toBeInstanceOf(GoalValidationError)

  // 在现有 AC-1 前插入新项时，生成的新 id 不能和已有 id 撞车。
  const inserted = await updateGoal(stores, requirementId, {
    criteria: [{ text: '新的第一项' }, { id: 'AC-1', text: '客户端可启动' }], expectedVersion: changed.version,
  }, human)
  expect(inserted.criteria.map((item) => item.id)).toEqual(['AC-2', 'AC-1'])
})

it('证据失效或产物撤回会降级完成度并阻止人工验收；证据运行必须属于同一需求且状态成功', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const first = await runForGoal(stores, requirementId, 'run-ok')
  const output = await artifact(stores, requirementId, 'reports/battle.md', 'battle replay', { runId: first.runId, nodeId: 'dev' })
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  expect(checked.criteria[0]).toMatchObject({ status: 'met' })

  // 证据运行变成失败后，读模型必须把验收项降级，且不能接受交付。
  await stores.runs.save({ ...first, status: 'failed' })
  const degraded = await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)
  expect(degraded.completion).toMatchObject({ met: 0, total: 2 })
  expect(degraded.evidenceIssues.join('\n')).toContain('不是成功状态')
  await expect(acceptGoal(stores, requirementId, { expectedVersion: checked.version }, human))
    .rejects.toBeInstanceOf(GoalValidationError)

  // 恢复运行状态后证据重新有效；撤回产物当前版本又会让它失效。
  await stores.runs.save(first)
  await expect(acceptGoal(stores, requirementId, { expectedVersion: checked.version }, human)).rejects.toBeInstanceOf(GoalValidationError)
  await withdrawArtifact(stores, { ref: { workspace: requirementId, path: output.path }, author: human, reason: '产物已删除' })
  const withdrawn = await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)
  expect(withdrawn.completion.met).toBe(0)
  expect(withdrawn.evidenceIssues.join('\n')).toContain('已撤回')
})

it('跨需求产物、跨需求运行、产出运行不一致和 Agent 无产出运行都不能登记为证据', async () => {
  const { stores, requirementId } = await setup()
  const other = await setup('另一个需求', '目标：另一个需求\n\n- 另一项')
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  await initializeGoal(other.stores, (await other.stores.workspaces.getRequirement(other.requirementId))!)

  const foreignRun = await run(other.stores, other.requirementId, 'run-foreign')
  const foreignOutput = await artifact(other.stores, other.requirementId, 'dist/foreign.txt', 'foreign', { runId: foreignRun.runId, nodeId: 'dev' })
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: foreignOutput.path, version: foreignOutput.version }, human))
    .rejects.toThrow(/证据产物或版本不存在/)

  // 产物写在当前需求，但产出运行属于另一个需求。
  const hijacked = await artifact(stores, requirementId, 'dist/hijacked.txt', 'hijacked', { runId: foreignRun.runId, nodeId: 'dev' })
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: hijacked.path, version: hijacked.version }, human))
    .rejects.toThrow(/不属于这个需求/)

  // 同一需求里换一次成功运行来"搭便车"也不行。
  const producer = await run(stores, requirementId, 'run-producer')
  const output = await artifact(stores, requirementId, 'dist/real.txt', 'real', { runId: producer.runId, nodeId: 'dev' })
  const otherRun = await run(stores, requirementId, 'run-other')
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version, runId: otherRun.runId }, human))
    .rejects.toThrow(/产出运行/)

  // 没有产出运行的产物只能由人显式确认，Agent 不能拿它当自己的证明。
  const unattributed = await artifact(stores, requirementId, 'dist/manual.txt', 'manual')
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: unattributed.path, version: unattributed.version }, agent))
    .rejects.toThrow(/产出运行/)
  const byHuman = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: unattributed.path, version: unattributed.version }, human)
  expect(byHuman.criteria[0]?.evidence.at(-1)).toMatchObject({ path: unattributed.path, by: human })
})

it('人工验收要求当前版本、无阻塞、全部必选项有效证据；Agent 不能验收或改目标', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  await expect(acceptGoal(stores, requirementId, { expectedVersion: 1 }, agent)).rejects.toBeInstanceOf(GoalValidationError)
  await expect(updateGoal(stores, requirementId, { objective: 'Agent 改目标' }, agent)).rejects.toBeInstanceOf(GoalValidationError)
  await expect(acceptGoal(stores, requirementId, {}, human)).rejects.toBeInstanceOf(GoalValidationError)

  const created = await runForGoal(stores, requirementId, 'run-1')
  const output = await artifact(stores, requirementId, 'dist/a.txt', 'a', { runId: created.runId, nodeId: 'dev' })
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  await expect(acceptGoal(stores, requirementId, { expectedVersion: checked.version + 1 }, human)).rejects.toBeInstanceOf(GoalVersionConflictError)

  const blocked = await updateGoal(stores, requirementId, { blocker: '还没跑通离线战斗', expectedVersion: checked.version }, human)
  expect(blocked.status).toBe('blocked')
  await expect(acceptGoal(stores, requirementId, { expectedVersion: blocked.version }, human)).rejects.toThrow(/阻塞/)

  // 必选 AC-2 还没证据，即使解除阻塞也不能验收。
  const cleared = await updateGoal(stores, requirementId, { blocker: null, expectedVersion: blocked.version }, human)
  await expect(acceptGoal(stores, requirementId, { expectedVersion: cleared.version }, human)).rejects.toThrow(/必选验收项/)
})

it('目标上下文带版本和证据定位，运行参数与提示词才能做受控更新', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-1')
  const output = await artifact(stores, requirementId, 'dist/a.txt', 'a', { runId: created.runId, nodeId: 'dev' })
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  const context = await goalContext(stores, requirementId)
  expect(context.version).toBe(checked.version)
  expect(context.criteria[0]).toMatchObject({ id: 'AC-1', status: 'met', evidence: [{ path: output.path, version: output.version, runId: created.runId }] })
})

it('Lead 形态运行（kind=task + workflowId=lead）不自动续跑；任务/流程运行才按检查点限流', async () => {
  const { stores, requirementId } = await setup()
  stores.config.lead = { ...(stores.config.lead ?? {}), autoContinue: true } as typeof stores.config.lead
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)

  const leadRun: RunState = {
    runId: 'run-lead', requirementId, workflowId: 'lead', workflowVersion: '1', status: 'succeeded', kind: 'task',
    startedAt: '2026-11-14T00:00:00.000Z', endedAt: '2026-11-14T00:01:00.000Z', args: {}, expansions: [], nodes: {},
  }
  await stores.runs.create(leadRun, snapshot)
  const lead = await recordRunFinished(stores, leadRun)
  expect(lead).toMatchObject({ checkpoint: { runKind: 'lead' }, recorded: true, autoContinue: false })
  const replay = await recordRunFinished(stores, leadRun)
  expect(replay.recorded).toBe(false)

  const task = await run(stores, requirementId, 'run-task-1', 'succeeded', 'task')
  expect((await recordRunFinished(stores, task)).autoContinue).toBe(true)
  for (const id of ['run-task-2', 'run-task-3']) {
    expect((await recordRunFinished(stores, await run(stores, requirementId, id, 'succeeded', 'task'))).autoContinue).toBe(true)
  }
  // 同一需求每小时最多 3 次自动续跑，第 4 次必须停下等人。
  expect((await recordRunFinished(stores, await run(stores, requirementId, 'run-task-4', 'succeeded', 'task'))).autoContinue).toBe(false)
  expect((await listCheckpoints(stores, requirementId)).filter((row) => row.autoContinue)).toHaveLength(3)
})

it('预算耗尽、待批准流程和待办会阻止自动续跑；目标状态不是 active 也不续跑', async () => {
  const { stores, requirementId } = await setup()
  stores.config.lead = { ...(stores.config.lead ?? {}), autoContinue: true } as typeof stores.config.lead
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)

  const exhausted = await run(stores, requirementId, 'run-exhausted')
  await stores.events.append(exhausted.runId, { type: 'budget.exhausted', actor: { type: 'system', id: 'engine' }, data: { budget: { tokens: 1 }, used: { tokens: 1, minutes: 0 }, ratio: 1 } })
  expect((await recordRunFinished(stores, exhausted)).autoContinue).toBe(false)

  expect((await recordRunFinished(stores, await run(stores, requirementId, 'run-pending'), { pendingProposal: async () => true })).autoContinue).toBe(false)

  const attention = await stores.attention.create({ requestId: 'ask-1', runId: 'run-pending', nodeId: 'dev', requirementId, ask: '需要人确认', form: 'approve' })
  expect(attention.answeredAt).toBeUndefined()
  expect((await recordRunFinished(stores, await run(stores, requirementId, 'run-attention'))).autoContinue).toBe(false)

  // 目标进入待验收后不再自动续跑：两项必选都登记有效证据即可。
  const created = await runForGoal(stores, requirementId, 'run-evidence')
  const output = await artifact(stores, requirementId, 'dist/proof.txt', 'proof', { runId: created.runId, nodeId: 'dev' })
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  await checkEvidence(stores, requirementId, { criterionId: 'AC-2', path: output.path, version: output.version }, agent)
  expect((await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)).status).toBe('awaiting_acceptance')
  expect((await recordRunFinished(stores, await run(stores, requirementId, 'run-awaiting'))).autoContinue).toBe(false)
})

it('重启后目标、检查点和证据仍然存在，自动续跑计数不会重置', async () => {
  const { root, stores, requirementId } = await setup()
  stores.config.lead = { ...(stores.config.lead ?? {}), autoContinue: true } as typeof stores.config.lead
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  for (const id of ['run-1', 'run-2', 'run-3']) {
    expect((await recordRunFinished(stores, await run(stores, requirementId, id, 'succeeded', 'task'))).autoContinue).toBe(true)
  }
  const reopened = await openProject(root)
  expect(await readGoal(reopened, requirementId)).toMatchObject({ version: 1, objective: '交付离线可玩战斗' })
  expect((await listCheckpoints(reopened, requirementId)).filter((row) => row.autoContinue)).toHaveLength(3)
  expect((await recordRunFinished(reopened, await run(reopened, requirementId, 'run-4', 'succeeded', 'task'))).autoContinue).toBe(false)
})

it('受控进展登记默认只补证据/下一步，不能改目标、验收项、阻塞或接受交付', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-1')
  const output = await artifact(stores, requirementId, 'dist/a.txt', 'a', { runId: created.runId, nodeId: 'dev' })
  const progressed = await recordGoalProgress(stores, requirementId, {
    criterionId: 'AC-1', path: output.path, version: output.version, nextAction: '继续做 AC-2',
  }, agent)
  // 默认登记不能把 pending 自动改成 met：证据保留，但完成状态仍由显式 complete 决定。
  expect(progressed.criteria[0]).toMatchObject({ status: 'pending' })
  expect(progressed.criteria[0]?.evidence).toHaveLength(1)
  expect(progressed.nextAction).toBe('继续做 AC-2')
  expect(progressed.objective).toBe('交付离线可玩战斗')
  expect(progressed.criteria).toHaveLength(2)
})

it('Agent 证据必须来自目标一致的运行：旧目标运行不能给新目标重新登记，当前目标快照可以', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const original = (await readGoal(stores, requirementId))!
  const oldRun = await run(stores, requirementId, 'run-old', 'succeeded', undefined, { __goal: await goalContext(stores, requirementId) })
  const output = await artifact(stores, requirementId, 'dist/game.exe', 'binary', { runId: oldRun.runId, nodeId: 'dev' })
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)

  const beforeChange = (await readGoal(stores, requirementId))!
  const changed = await updateGoal(stores, requirementId, { objective: '改成交付联机战斗', expectedVersion: beforeChange.version }, human)
  expect(changed.criteria.every((item) => item.evidence.length === 0)).toBe(true)
  // 同一个旧运行不能把旧产物重新登记到新目标下。
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent))
    .rejects.toThrow(/目标与当前目标不一致/)

  // 当前目标下重新产出的运行可以登记。
  const currentRun = await run(stores, requirementId, 'run-new', 'succeeded', undefined, { __goal: await goalContext(stores, requirementId) })
  const fresh = await artifact(stores, requirementId, 'dist/game-v2.exe', 'binary-v2', { runId: currentRun.runId, nodeId: 'dev' })
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: fresh.path, version: fresh.version }, agent)
  expect(checked.criteria[0]).toMatchObject({ status: 'met' })

  // 支持运行声明了验收项关系时，未声明的验收项不能被登记。
  const supportRun = await run(stores, requirementId, 'run-support', 'succeeded', undefined, {
    __goal: await goalContext(stores, requirementId), goalPurpose: '补验证', goalCriterionIds: ['AC-2'],
  })
  const support = await artifact(stores, requirementId, 'dist/support.txt', 'support', { runId: supportRun.runId, nodeId: 'dev' })
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: support.path, version: support.version }, agent))
    .rejects.toThrow(/没有声明验收项 AC-1/)
})

it('产物对象内容缺失或被替换时不能登记为证据', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const created = await runForGoal(stores, requirementId, 'run-1')
  const output = await artifact(stores, requirementId, 'dist/broken.bin', 'payload', { runId: created.runId, nodeId: 'dev' })
  const record = (await stores.workspaces.listArtifacts(requirementId)).find((item) => item.path === output.path)!
  const object = join(stores.meshonalDir, 'objects', record.versions[0]!.sha256)
  await rm(object)
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent))
    .rejects.toThrow(/内容无法读取|内容缺失/)
  await writeFile(object, 'tampered')
  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent))
    .rejects.toThrow(/哈希不一致/)
})

it('旧运行没有目标快照时 Agent 不能登记证据，人工确认复用仍允许', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const legacyRun = await run(stores, requirementId, 'run-legacy')
  const output = await artifact(stores, requirementId, 'reports/legacy-research.md', 'research', { runId: legacyRun.runId, nodeId: 'dev' })

  await expect(checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent))
    .rejects.toThrow(/未绑定当前目标/)
  await expect(recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent))
    .rejects.toThrow(/未绑定当前目标/)

  // 人工可以明确确认复用历史材料，记录里保留人工提交者。
  const byHuman = await checkEvidence(stores, requirementId, {
    criterionId: 'AC-1', path: output.path, version: output.version, note: '人工确认复用历史调研',
  }, human)
  expect(byHuman.criteria[0]).toMatchObject({ status: 'met' })
  expect(byHuman.criteria[0]?.evidence.at(-1)).toMatchObject({ path: output.path, by: human })
})

it('读取时把没有当前目标溯源的旧 Agent 证据降级，人工证据不受影响', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const first = await runForGoal(stores, requirementId, 'run-ok')
  const output = await artifact(stores, requirementId, 'reports/verified.md', 'verified', { runId: first.runId, nodeId: 'dev' })
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  expect(checked.criteria[0]).toMatchObject({ status: 'met' })
  expect((await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)).completion.met).toBe(1)

  // 模拟加固前登记的旧证据：产物和运行都还在，但运行快照没有绑定目标。
  await stores.runs.save({ ...first, args: {} })
  const degraded = await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)
  expect(degraded.completion.met).toBe(0)
  expect(degraded.evidenceIssues.join('\n')).toContain('缺少当前目标溯源')
})

it('持久目标解除阻塞后需求回到 active；可修复的终态失败不永久 blocked；legacy 保留原口径；start:false 保持 draft', async () => {
  const { stores, requirementId } = await setup()
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  await createGoalDrive(stores, requirementId, { enabled: true, actor: human, reason: '测试开启' })
  const blockedGoal = await updateGoal(stores, requirementId, { blocker: '等待外部账号' }, human)
  expect((await stores.workspaces.getRequirement(requirementId))!.status).toBe('blocked')
  const cleared = await updateGoal(stores, requirementId, { blocker: null, expectedVersion: blockedGoal.version }, human)
  expect(cleared.status).toBe('active')
  expect((await stores.workspaces.getRequirement(requirementId))!.status).toBe('active')
  expect((await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)).status).toBe('active')

  // 可自主修复的终态失败：即使需求上残留 blocked，持久 Goal 仍按 active 收敛。
  await run(stores, requirementId, 'run-fixable-failure', 'failed')
  await stores.workspaces.updateRequirement(requirementId, { status: 'blocked' })
  await syncRequirementStatus(stores, requirementId)
  expect((await stores.workspaces.getRequirement(requirementId))!.status).toBe('active')

  // legacy（没有目标文件）保持原口径：raw blocked 仍然是 blocked。
  const legacy = await stores.workspaces.createRequirement({ title: '历史需求' })
  await stores.workspaces.updateRequirement(legacy.id, { status: 'blocked' })
  await syncRequirementStatus(stores, legacy.id)
  expect((await stores.workspaces.getRequirement(legacy.id))!.status).toBe('blocked')
  expect(requirementStatus(undefined, 'blocked')).toBe('blocked')

  // 人明确 start:false：目标已建立但持续推进暂停时保持 draft；开启后不再长期显示 draft。
  const paused = await setup('暂不启动', '目标：暂不启动\n\n- [ ] 稍后启动')
  await initializeGoal(paused.stores, (await paused.stores.workspaces.getRequirement(paused.requirementId))!)
  await createGoalDrive(paused.stores, paused.requirementId, { enabled: false, actor: human, reason: '创建时选择暂不启动' })
  await syncRequirementStatus(paused.stores, paused.requirementId)
  expect((await paused.stores.workspaces.getRequirement(paused.requirementId))!.status).toBe('draft')
  await enableGoalDrive(paused.stores, paused.requirementId, {}, human)
  await syncRequirementStatus(paused.stores, paused.requirementId)
  expect((await paused.stores.workspaces.getRequirement(paused.requirementId))!.status).toBe('active')
})

async function acceptReady(stores: ProjectStores, requirementId: string, tag: string): Promise<{ version: number; path: string }> {
  const created = await runForGoal(stores, requirementId, `run-accept-${tag}`)
  const output = await artifact(stores, requirementId, `dist/${tag}.txt`, tag, { runId: created.runId, nodeId: 'dev' })
  const first = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  const second = await checkEvidence(stores, requirementId, { criterionId: 'AC-2', path: output.path, version: output.version }, agent)
  expect(second.version).toBe(first.version + 1)
  const accepted = await acceptGoal(stores, requirementId, { expectedVersion: second.version }, human)
  return { version: accepted.version, path: output.path }
}

it('接受后修改目标或证据失效只恢复此前明确开启的推进，不自动接受交付', async () => {
  const changed = await setup()
  await initializeGoal(changed.stores, (await changed.stores.workspaces.getRequirement(changed.requirementId))!)
  await createGoalDrive(changed.stores, changed.requirementId, { enabled: true, actor: human, reason: '测试开启' })
  await acceptReady(changed.stores, changed.requirementId, 'changed')
  expect(await readGoalDrive(changed.stores, changed.requirementId)).toMatchObject({ enabled: false, phase: 'stopped', autoResumeOnReopen: true })

  const edited = await updateGoal(changed.stores, changed.requirementId, { objective: '交付联机战斗' }, human)
  expect(edited.status).toBe('active')
  expect(await readGoalDrive(changed.stores, changed.requirementId)).toMatchObject({ enabled: true, phase: 'scheduled' })
  expect((await changed.stores.workspaces.getRequirement(changed.requirementId))!.status).toBe('active')

  const invalid = await setup()
  await initializeGoal(invalid.stores, (await invalid.stores.workspaces.getRequirement(invalid.requirementId))!)
  await createGoalDrive(invalid.stores, invalid.requirementId, { enabled: true, actor: human, reason: '测试开启' })
  const accepted = await acceptReady(invalid.stores, invalid.requirementId, 'invalid')
  await withdrawArtifact(invalid.stores, { ref: { workspace: invalid.requirementId, path: accepted.path }, author: human, reason: '证据产物被撤回' })
  expect((await readGoalView(invalid.stores, (await invalid.stores.workspaces.getRequirement(invalid.requirementId))!)).status).not.toBe('accepted')
  expect(await resumeGoalDriveIfIncomplete(invalid.stores, invalid.requirementId)).toBe(true)
  expect(await readGoalDrive(invalid.stores, invalid.requirementId)).toMatchObject({ enabled: true, phase: 'scheduled' })

  const paused = await setup()
  await initializeGoal(paused.stores, (await paused.stores.workspaces.getRequirement(paused.requirementId))!)
  await createGoalDrive(paused.stores, paused.requirementId, { enabled: true, actor: human, reason: '测试开启' })
  await acceptReady(paused.stores, paused.requirementId, 'paused')
  await pauseGoalDrive(paused.stores, paused.requirementId, {}, human)
  await updateGoal(paused.stores, paused.requirementId, { objective: '人工暂停后的新目标' }, human)
  expect(await readGoalDrive(paused.stores, paused.requirementId)).toMatchObject({ enabled: false, phase: 'paused' })
  expect(await resumeGoalDriveIfIncomplete(paused.stores, paused.requirementId)).toBe(false)
  expect(await readGoalDrive(paused.stores, paused.requirementId)).toMatchObject({ enabled: false, phase: 'paused' })
})

it('GoalDriver：有待办时等待、人工答完后自动推进、连续环境失败触发熔断、无进展连续停滞自动暂停', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-goal-drive-'))
  roots.push(root)
  const stores = await initProject(root)
  const req = await stores.workspaces.createRequirement({ title: '持续推进测试' })
  await setLegacyGoalDriveEnabled(stores.meshonalDir, req.id, true, { type: 'human', id: 'owner' })

  // 1. 有 pending 待办时进入 waiting
  await stores.attention.create({
    requestId: 'r1:ask', runId: 'run-1', nodeId: 'ask', requirementId: req.id, ask: '确认环境？', form: 'approve',
  })
  const dispatch = vi.fn(async () => ({ actions: ['start_run'] }))
  const resumeRun = vi.fn(async () => {})
  let clock = Date.parse('2026-11-23T06:00:00.000Z')
  const driver = createLegacyGoalDriver({ stores, resumeRun, dispatchDriveTurn: dispatch, cooldownMs: 1000, now: () => clock })

  expect((await driver.tick(req.id)).action).toBe('waiting')
  expect(dispatch).not.toHaveBeenCalled()

  // 2. 人工回答后立即唤醒推进
  await stores.attention.answer('r1:ask', { decision: 'approve', by: { type: 'human', id: 'owner' } })
  clock += 5000
  expect((await driver.tick(req.id)).action).toBe('dispatched')
  expect(dispatch).toHaveBeenCalledTimes(1)

  // 3. 连续 3 次环境 502 失败触发熔断
  dispatch.mockRejectedValue(new Error('502 Bad Gateway'))
  for (let i = 0; i < 3; i++) {
    clock += 5000
    await driver.tick(req.id)
  }
  const tripped = await readGoalDriveState(stores.meshonalDir, req.id)
  expect(tripped?.phase).toBe('circuit_open')
  expect((await driver.tick(req.id)).action).toBe('circuit_open')

  // 4. 冷却后无实质动作连续停滞 6 次自动暂停
  clock += 20 * 60_000
  dispatch.mockResolvedValue({ actions: [] })
  for (let i = 0; i < 6; i++) {
    clock += 5000
    await driver.tick(req.id)
  }
  clock += 5000
  expect((await driver.tick(req.id)).action).toBe('paused')
  expect((await readGoalDriveState(stores.meshonalDir, req.id))?.enabled).toBe(false)
})

it('GoalDriver 自动续跑因重启中断的 running 运行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-goal-resume-'))
  roots.push(root)
  const stores = await initProject(root)
  const req = await stores.workspaces.createRequirement({ title: '中断恢复' })
  await setLegacyGoalDriveEnabled(stores.meshonalDir, req.id, true, { type: 'human', id: 'owner' })
  await stores.runs.save({
    runId: 'run-interrupted-1',
    requirementId: req.id,
    workflowId: 'demo',
    workflowVersion: '1',
    status: 'running',
    startedAt: '2026-11-23T05:00:00.000Z',
    args: {},
    expansions: [],
    nodes: {},
  })
  const resumeRun = vi.fn(async () => {})
  const driver = createLegacyGoalDriver({ stores, resumeRun, dispatchDriveTurn: async () => ({ actions: [] }) })
  const res = await driver.tick(req.id)
  expect(res).toEqual({ requirementId: req.id, action: 'resumed_interrupted', reason: 'run-interrupted-1' })
  expect(resumeRun).toHaveBeenCalledWith(req.id, 'run-interrupted-1')
})
