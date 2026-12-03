import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { initProject, openProject } from '../store/project.js'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, RunState, WorkflowSnapshot } from '../types.js'
import { initializeGoal, readGoalView, updateGoal } from './service.js'
import { acceptGoal, checkEvidence, reopenGoal } from './service.js'
import { goalContext } from './service.js'
import { GoalValidationError, GoalVersionConflictError } from './store.js'
import {
  controlGoalDrive, createGoalDrive, driveFile, driveView, enableGoalDrive, pauseGoalDrive,
  readGoalDrive, resumeGoalDrive, saveGoalDriveRuntime, stopGoalDriveOnAccept, resumeGoalDriveOnReopen,
} from './drive.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const human: Actor = { type: 'human', id: 'alice' }
const agent: Actor = { type: 'agent', role: 'dev', harness: 'mock' }
const snapshot: WorkflowSnapshot = { id: 'flow', title: '交付流程', version: '1', stages: [], nodes: [] }

async function setup(description = '目标：交付离线可玩战斗\n\n- [ ] 客户端可启动\n- [ ] 战斗可复现'): Promise<{ root: string; stores: ProjectStores; requirementId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-drive-'))
  roots.push(root)
  const stores = await initProject(root)
  const created = await stores.workspaces.createRequirement({ title: '离线可玩战斗' })
  const requirement = await stores.workspaces.updateRequirement(created.id, { description })
  return { root, stores, requirementId: requirement.id }
}

async function run(stores: ProjectStores, requirementId: string, runId: string, status: RunState['status'], args: RunState['args'] = {}): Promise<RunState> {
  const state: RunState = {
    runId, requirementId, workflowId: 'flow', workflowVersion: '1', status,
    startedAt: '2026-11-14T00:00:00.000Z', ...(status === 'running' ? {} : { endedAt: '2026-11-14T00:10:00.000Z' }),
    args, expansions: [], nodes: {},
  }
  await stores.runs.create(state, snapshot)
  return state
}

const exists = async (file: string): Promise<boolean> => access(file).then(() => true, () => false)

it('历史目标没有 sidecar 时默认不开启；读请求不写盘，普通人工编辑也不会隐式开启', async () => {
  const { stores, requirementId } = await setup()
  const requirement = (await stores.workspaces.getRequirement(requirementId))!
  await initializeGoal(stores, requirement)
  expect(await exists(driveFile(stores, requirementId))).toBe(false)

  const view = await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)
  expect(view.drive).toEqual({ enabled: false, version: 0, phase: 'idle', failures: 0, stagnant: 0 })
  expect(await exists(driveFile(stores, requirementId))).toBe(false)

  // 历史目标已存在：人工改目标/验收项不能顺手把存量需求全部启动。
  await updateGoal(stores, requirementId, { objective: '交付离线可玩战斗 v2' }, human)
  expect(await exists(driveFile(stores, requirementId))).toBe(false)
  expect((await readGoalDrive(stores, requirementId))).toBeUndefined()
})

it('人首次建立目标后自动开启持续推进；人暂停后跨重启保留，Agent 不能暂停/开启', async () => {
  const { root, stores, requirementId } = await setup()
  await updateGoal(stores, requirementId, {
    objective: '交付离线可玩战斗', criteria: [{ text: '客户端可启动' }, { text: '战斗可复现' }],
  }, human)
  const created = (await readGoalDrive(stores, requirementId))!
  expect(created).toMatchObject({ enabled: true, phase: 'scheduled', enabledBy: human })
  expect(created.version).toBe(1)

  const paused = await pauseGoalDrive(stores, requirementId, { expectedVersion: 1, note: '先停一下' }, human)
  expect(paused).toMatchObject({ enabled: false, phase: 'paused', reason: '先停一下', pausedBy: human })
  expect(paused.version).toBe(2)
  await expect(pauseGoalDrive(stores, requirementId, {}, agent)).rejects.toBeInstanceOf(GoalValidationError)
  await expect(enableGoalDrive(stores, requirementId, {}, agent)).rejects.toBeInstanceOf(GoalValidationError)

  // 重启后仍然暂停；旧页面的版本继续冲突。
  const reopened = await openProject(root)
  expect(await readGoalDrive(reopened, requirementId)).toMatchObject({ enabled: false, phase: 'paused', version: 2 })
  await expect(resumeGoalDrive(reopened, requirementId, { expectedVersion: 1 }, human)).rejects.toBeInstanceOf(GoalVersionConflictError)
  const resumed = await resumeGoalDrive(reopened, requirementId, { expectedVersion: 2 }, human)
  expect(resumed).toMatchObject({ enabled: true, phase: 'scheduled', version: 3 })
  expect(resumed.nextWakeAt).toBeTruthy()
})

it('目标编辑不会抹去暂停；暂停后 driver 的运行时写入不能把 enabled 覆盖回来', async () => {
  const { stores, requirementId } = await setup()
  await updateGoal(stores, requirementId, { objective: '交付离线可玩战斗', criteria: [{ text: '客户端可启动' }] }, human)
  const paused = await pauseGoalDrive(stores, requirementId, {}, human)
  expect(paused.enabled).toBe(false)

  await updateGoal(stores, requirementId, { objective: '交付离线可玩战斗 v2', expectedVersion: 1 }, human)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: false, phase: 'paused', version: 2 })

  // 旧 controlVersion 的在途 tick 写运行时状态必须被守卫拒绝。
  const stale = await saveGoalDriveRuntime(stores, requirementId, { phase: 'working', reason: '旧 tick' }, { controlVersion: paused.version, enabled: true })
  expect(stale).toMatchObject({ enabled: false, phase: 'paused', reason: '人暂停持续推进' })

  // 当前版本的运行时写入只改 phase/nextWakeAt，不递增控制版本。
  const live = (await readGoalDrive(stores, requirementId))!
  const updated = await saveGoalDriveRuntime(stores, requirementId, { phase: 'waiting', nextWakeAt: '2026-11-14T01:00:00.000Z' }, { controlVersion: live.version, enabled: false })
  expect(updated).toMatchObject({ enabled: false, phase: 'waiting', version: live.version })
})

it('创建 sidecar 幂等，不覆盖已有暂停；resume/enable 语义可区分', async () => {
  const { stores, requirementId } = await setup()
  await createGoalDrive(stores, requirementId, { enabled: true, actor: human, reason: '创建' })
  const paused = await pauseGoalDrive(stores, requirementId, {}, human)
  const again = await createGoalDrive(stores, requirementId, { enabled: true, actor: human, reason: '重复创建' })
  expect(again).toMatchObject({ enabled: false, phase: 'paused', version: paused.version })

  // 没有 sidecar 时 pause 明确建立暂停记录，之后 enable 才能开启。
  const other = await setup()
  const pausedOnly = await pauseGoalDrive(other.stores, other.requirementId, {}, human)
  expect(pausedOnly).toMatchObject({ enabled: false, phase: 'paused', version: 1 })
  const enabled = await controlGoalDrive(other.stores, other.requirementId, { action: 'enable', expectedVersion: 1 }, human)
  expect(enabled).toMatchObject({ enabled: true, phase: 'scheduled', version: 2 })
})

it('接受交付自动停止推进，reopen 只恢复接受前明确开启的意图；人暂停过的不恢复', async () => {
  const { stores, requirementId } = await setup('目标：交付离线可玩战斗\n\n- [ ] 客户端可启动')
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  await createGoalDrive(stores, requirementId, { enabled: true, actor: human, reason: '开启' })
  const created = await run(stores, requirementId, 'run-1', 'succeeded', { __goal: await goalContext(stores, requirementId) })
  const output = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'dist/game.exe' }, content: 'binary',
    kind: 'output', author: agent, producedBy: { runId: created.runId, nodeId: 'dev' } })
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  expect(checked.status).toBe('awaiting_acceptance')

  await acceptGoal(stores, requirementId, { expectedVersion: checked.version }, human)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: false, phase: 'stopped', autoResumeOnReopen: true })

  const reopened = await reopenGoal(stores, requirementId, human)
  expect(reopened.status).toBe('awaiting_acceptance')
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: true, phase: 'scheduled', autoResumeOnReopen: false })

  // 人在接受前已暂停：接受不改授权意图，reopen 也不能自动恢复。
  const other = await setup('目标：交付离线可玩战斗\n\n- [ ] 客户端可启动')
  await initializeGoal(other.stores, (await other.stores.workspaces.getRequirement(other.requirementId))!)
  await createGoalDrive(other.stores, other.requirementId, { enabled: true, actor: human, reason: '开启' })
  await pauseGoalDrive(other.stores, other.requirementId, {}, human)
  const otherRun = await run(other.stores, other.requirementId, 'run-1', 'succeeded', { __goal: await goalContext(other.stores, other.requirementId) })
  const otherOutput = await other.stores.workspaces.writeArtifact({ ref: { workspace: other.requirementId, path: 'dist/game.exe' }, content: 'binary',
    kind: 'output', author: agent, producedBy: { runId: otherRun.runId, nodeId: 'dev' } })
  const otherChecked = await checkEvidence(other.stores, other.requirementId, { criterionId: 'AC-1', path: otherOutput.path, version: otherOutput.version }, agent)
  await acceptGoal(other.stores, other.requirementId, { expectedVersion: otherChecked.version }, human)
  expect(await readGoalDrive(other.stores, other.requirementId)).toMatchObject({ enabled: false, phase: 'paused', autoResumeOnReopen: false })
  await resumeGoalDriveOnReopen(other.stores, other.requirementId)
  expect(await readGoalDrive(other.stores, other.requirementId)).toMatchObject({ enabled: false, phase: 'paused' })
  expect(driveView(await readGoalDrive(other.stores, other.requirementId))).toMatchObject({ enabled: false, phase: 'paused' })
})

it('清除 blocker 后若没有其他真实阻塞，目标与需求都恢复 active', async () => {
  const { stores, requirementId } = await setup('目标：交付离线可玩战斗\n\n- [ ] 客户端可启动')
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const blocked = await updateGoal(stores, requirementId, { blocker: '迁移写入了过宽的阻塞' }, human)
  expect(blocked.status).toBe('blocked')
  expect((await stores.workspaces.getRequirement(requirementId))!.status).toBe('blocked')

  // 最近一次真实运行成功：清 blocker 后不应保留历史 blocked。
  await run(stores, requirementId, 'run-ok', 'succeeded')
  const cleared = await updateGoal(stores, requirementId, { blocker: null, expectedVersion: blocked.version }, human)
  expect(cleared.status).toBe('active')
  expect((await stores.workspaces.getRequirement(requirementId))!.status).toBe('active')
})

it('最近一次运行是终态失败时，持久目标按可自主修复处理，不永久 blocked', async () => {
  const { stores, requirementId } = await setup('目标：交付离线可玩战斗\n\n- [ ] 客户端可启动')
  await initializeGoal(stores, (await stores.workspaces.getRequirement(requirementId))!)
  const blocked = await updateGoal(stores, requirementId, { blocker: '真实失败' }, human)
  await run(stores, requirementId, 'run-failed', 'failed')
  const cleared = await updateGoal(stores, requirementId, { blocker: null, expectedVersion: blocked.version }, human)
  expect(cleared.status).toBe('active')
  // 终态失败可以由 driver/Lead 继续修复；需求不能因为一次失败永久钉在 blocked。
  expect((await stores.workspaces.getRequirement(requirementId))!.status).toBe('active')
})

it('stopGoalDriveOnAccept 对没有 sidecar 的目标不写盘', async () => {
  const { stores, requirementId } = await setup()
  await stopGoalDriveOnAccept(stores, requirementId, human)
  expect(await exists(driveFile(stores, requirementId))).toBe(false)
})
