import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initProject, openProject } from '../store/project.js'
import type { ProjectStores } from '../interfaces.js'
import type { Actor } from '../types.js'
import { initializeGoal, checkEvidence, acceptGoal, updateGoal, goalContext, recordGoalProgress, readGoalView } from './service.js'
import { appendCheckpoint } from './store.js'
import { driveLeaseFile, driveView, enableGoalDrive, pauseGoalDrive, readGoalDrive, resumeGoalDrive, saveGoalDriveRuntime } from './drive.js'
import { createGoalDriver, type GoalDriverLead, type GoalDriverTickResult } from './driver.js'
import { LeadTurnError } from '../lead/contracts.js'
import * as driveApi from './drive.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const human: Actor = { type: 'human', id: 'alice' }
const agent: Actor = { type: 'agent', role: 'dev', harness: 'mock' }

async function setup(): Promise<{ stores: ProjectStores; requirementId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-driver-'))
  roots.push(root)
  const stores = await initProject(root)
  const created = await stores.workspaces.createRequirement({ title: '离线可玩战斗' })
  const requirement = await stores.workspaces.updateRequirement(created.id, { description: '目标：交付离线可玩战斗\n\n- [ ] 客户端可启动' })
  await initializeGoal(stores, requirement)
  await enableGoalDrive(stores, requirement.id, { note: '测试开启' }, human)
  return { stores, requirementId: requirement.id }
}

/** 可注入时钟：驱动内部的轮询/冷却/退避全部由测试推进，不依赖真实 sleep。要让测试里真实发生的事算“回合之后”，用 clock(0)。 */
function clock(ahead = 60_000) {
  let ms = Date.now() + ahead
  const timers = new Set<{ fn: () => void; at: number }>()
  return {
    now: () => ms,
    setTimer: (fn: () => void, delay: number) => { const timer = { fn, at: ms + delay }; timers.add(timer); return timer },
    clearTimer: (handle: unknown) => { timers.delete(handle as { fn: () => void; at: number }) },
    advance(delta: number) {
      ms += delta
      for (const timer of [...timers]) if (timer.at <= ms) { timers.delete(timer); timer.fn() }
    },
  }
}

function stub(result: (call: number) => Promise<GoalDriverTickResult> | GoalDriverTickResult = () => ({ run: { runId: 'lead-run' }, results: [] })) {
  let calls = 0
  const seen: Array<{ requirementId: string; reason?: string }> = []
  const lead: GoalDriverLead = {
    goalTick: async (requirementId, input) => { calls += 1; seen.push({ requirementId, ...(input?.reason ? { reason: input.reason } : {}) }); return result(calls) },
  }
  return { lead, calls: () => calls, seen }
}

function driverFor(stores: ProjectStores, lead: GoalDriverLead | undefined, time: ReturnType<typeof clock>) {
  return createGoalDriver({
    stores, getLead: () => lead, now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer,
    pollMs: 1_000, cooldownMs: 5_000, failureBaseMs: 1_000, failureMaxMs: 60_000, circuitBaseMs: 30_000, circuitMaxMs: 120_000,
  })
}

const envFailure = (kind = '服务暂不可用'): LeadTurnError => new LeadTurnError(`Lead 回合失败：${kind}`, kind)

it.each(['wake', 'restart'])('持久等待在人工回答后会推进（%s）', async (mode) => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const runtime = stub(() => ({ results: [{ action: 'dispatch_task', ok: true, message: '已派发' }] }))
  const waiting = driverFor(stores, runtime.lead, time)
  await stores.attention.create({ requestId: 'approval', runId: 'run-old', nodeId: 'lead', requirementId, ask: '可执行？', form: 'approve' })
  await waiting.tick()
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'waiting' })
  expect(runtime.calls()).toBe(0)
  if (mode === 'restart') await waiting.stop()
  await stores.attention.answer('approval', { by: human, decision: 'approve' })
  const driver = mode === 'restart' ? driverFor(await openProject(stores.projectDir), runtime.lead, time) : waiting
  if (mode === 'restart') { time.advance(10_001); driver.start() }
  else driver.wake(requirementId)
  try {
    await driver.tick()
    expect(runtime.calls()).toBe(1)
    expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'scheduled', enabled: true })
    await driver.tick()
    expect(runtime.calls()).toBe(1)
  } finally { await driver.stop() }
})

async function workRun(stores: ProjectStores, requirementId: string, runId: string, status: 'running' | 'succeeded' | 'failed' | 'cancelled'): Promise<void> {
  const run = {
    runId, requirementId, workflowId: 'task:dev', workflowVersion: '1', status,
    kind: 'task' as const, startedAt: '2026-11-14T00:00:00.000Z',
    ...(status === 'running' ? {} : { endedAt: '2026-11-14T00:10:00.000Z' }),
    args: {}, expansions: [], nodes: {},
  }
  await stores.runs.create(run, { id: 'task:dev', title: '临时任务', version: '1', stages: [], nodes: [] })
  if (status === 'running') {
    await mkdir(join(stores.meshonalDir, 'runs', runId), { recursive: true })
    await writeFile(join(stores.meshonalDir, 'runs', runId, 'lease.json'), JSON.stringify({ pid: process.pid, host: hostname() }))
  }
}

/** 连续三次同类环境失败，推进到熔断打开。 */
async function openCircuit(driver: ReturnType<typeof driverFor>, time: ReturnType<typeof clock>): Promise<void> {
  await driver.tick()
  time.advance(1_001)
  await driver.tick()
  time.advance(2_001)
  await driver.tick()
}

it('刚开启先核对一次；只回复没动作就停着，过多久都不按时间再叫 Lead', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  expect(stubLead.seen[0]).toEqual({ requirementId, reason: '测试开启。还差 1 条必选验收标准，接着做下一步' })
  const record = (await readGoalDrive(stores, requirementId))!
  expect(record).toMatchObject({ phase: 'idle', reason: 'Lead 上一回合只回了话，没有下一步动作', stagnant: 1, failures: 0 })
  expect(record.nextWakeAt).toBeUndefined()

  // 没有新进展时，时间过去和空唤醒都不花 Token，也不反复写盘。
  time.advance(86_400_000)
  await driver.tick()
  driver.wake(requirementId)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  expect((await readGoalDrive(stores, requirementId))!.updatedAt).toBe(record.updatedAt)
})

const proposal = (id: string, requirementId: string, patch: object) => ({
  id, title: '换成短流程', status: 'pending', createdAt: '2026-11-14T00:00:00.000Z',
  steps: [{ kind: 'command', commandId: 'workflow.create', input: { requirementId, workflowId: 'short' } }], ...patch,
})

it.each<[string, string, boolean, (stores: ProjectStores, id: string, at: string) => Promise<unknown>]>([
  ['运行结束', '运行 run-new 失败了', false, async (stores, id, at) => {
    await workRun(stores, id, 'run-new', 'failed')
    await stores.runs.save({ ...(await stores.runs.get('run-new'))!, endedAt: at })
  }],
  ['运行中断', '运行 run-dead 中断了', false, async (stores, id) => {
    await workRun(stores, id, 'run-dead', 'running')
    await writeFile(join(stores.meshonalDir, 'runs', 'run-dead', 'lease.json'), JSON.stringify({ pid: 999_999, host: hostname() }))
  }],
  ['待办回答', '待办已处理：用哪个账号？', true, async (stores, id) => {
    await stores.attention.create({ requestId: 'ask-new', runId: 'run-1', nodeId: 'dev', requirementId: id, ask: '用哪个账号？', form: 'answer' })
    await stores.attention.answer('ask-new', { by: human, answer: '测试账号' })
  }],
  ['提案批准', '提案「换成短流程」已批准', true, async (stores, id, at) => {
    const dir = join(stores.meshonalDir, 'space-steward', 'proposals')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'prop-1.json'), JSON.stringify(proposal('prop-1', id, { status: 'applied', decidedAt: at })))
  }],
  ['改目标', '有人改了目标、验收标准或证据', true, async (stores, id) => updateGoal(stores, id, { nextAction: '先补联机用例' }, human)],
  ['点继续', '有人让你接着推进', true, async (stores, id) => resumeGoalDrive(stores, id, {}, human)],
])('停着的时候有新进展就叫一次：%s', async (_, text, byHuman, happen) => {
  const { stores, requirementId } = await setup()
  const time = clock(0)
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  await new Promise((resolve) => setTimeout(resolve, 2))
  await happen(stores, requirementId, new Date(time.now() + 1).toISOString())
  time.advance(1_000)
  await driver.tick()
  expect(stubLead.calls()).toBe(2)
  expect(stubLead.seen[1]!.reason).toContain(text)
  expect((await readGoalDrive(stores, requirementId))!).toMatchObject({ phase: 'idle', rounds: byHuman ? 1 : 2 })
  // 同一件事只说一次。
  time.advance(60_000)
  await driver.tick()
  expect(stubLead.calls()).toBe(2)
})

it('连着 8 回合验收没往前走就停下等人；运行再结束也不叫，人点继续才重新算', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  let run = 0
  const ended = async () => {
    const runId = `run-round-${run += 1}`
    await workRun(stores, requirementId, runId, 'failed')
    await stores.runs.save({ ...(await stores.runs.get(runId))!, endedAt: new Date(time.now() + 1).toISOString() })
    time.advance(6_000)
  }
  const stubLead = stub(() => ({ results: [{ action: 'dispatch_task', ok: true, message: '已派发' }] }))
  const driver = driverFor(stores, stubLead.lead, time)
  for (let round = 0; round < 8; round++) { await driver.tick(); await ended() }
  expect(stubLead.calls()).toBe(8)
  await driver.tick()
  await ended()
  await driver.tick()
  expect(stubLead.calls()).toBe(8)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: true, phase: 'blocked', reason: '连着 8 回合没有新的验收标准拿到证据，先停下等你看方向' })

  await resumeGoalDrive(stores, requirementId, {}, human)
  await driver.tick()
  expect(stubLead.calls()).toBe(9)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'scheduled', rounds: 1 })
})

it('人刚回答完、运行正要接着跑时不抢先叫 Lead；一分钟还没起来才叫', async () => {
  const { stores, requirementId } = await setup()
  const time = clock(0)
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  await workRun(stores, requirementId, 'run-waiting', 'succeeded')
  await stores.runs.save({ ...(await stores.runs.get('run-waiting'))!, status: 'waiting_human', endedAt: undefined })
  await stores.attention.create({ requestId: 'ask-2', runId: 'run-waiting', nodeId: 'dev', requirementId, ask: '继续吗？', form: 'approve' })
  await stores.attention.answer('ask-2', { by: human, decision: 'approve' })
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'working', reason: '运行 run-waiting 正要接着跑' })
  time.advance(120_000)
  await driver.tick()
  expect(stubLead.calls()).toBe(2)
})

it('实际动作后进入冷却并重置无进展计数', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub(() => ({ run: { runId: 'lead-run' }, results: [{ action: 'start_run', ok: true, message: '运行已启动' }] }))
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  const record = (await readGoalDrive(stores, requirementId))!
  expect(record).toMatchObject({ phase: 'scheduled', stagnant: 0, lastAction: 'start_run' })
  expect(Date.parse(record.nextWakeAt!)).toBe(time.now() + 5_000)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('在途 tick 期间暂停：暂停版本获胜，回合结束后不再派活', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  let release!: (value: GoalDriverTickResult) => void
  const gate = new Promise<GoalDriverTickResult>((resolve) => { release = resolve })
  let calls = 0
  const lead: GoalDriverLead = { goalTick: async () => { calls += 1; return gate } }
  const driver = driverFor(stores, lead, time)
  const running = driver.tick()
  await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 })

  await pauseGoalDrive(stores, requirementId, {}, human)
  release({ run: { runId: 'lead-run' }, results: [] })
  await running
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: false, phase: 'paused' })
  await driver.tick()
  expect(calls).toBe(1)
})

it('目标被接受后停止；等待人工验收/阻塞/待办/待批提案/在途运行时不调用 Lead', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)

  // 阻塞
  const blocked = await updateGoal(stores, requirementId, { blocker: '等待外部账号' }, human)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'waiting', reason: expect.stringContaining('等待外部账号') })
  await updateGoal(stores, requirementId, { blocker: null, expectedVersion: blocked.version }, human)
  time.advance(10_001)

  // 待办
  await stores.attention.create({ requestId: 'ask-1', runId: 'run-1', nodeId: 'dev', requirementId, ask: '需要人确认', form: 'approve' })
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, requirementId))!.reason).toContain('等待人工处理')

  // 依赖当前需求的待批提案
  await stores.attention.answer('ask-1', { by: human, decision: 'approve', answer: '同意' })
  time.advance(10_001)
  await mkdir(join(stores.meshonalDir, 'steward', 'alice', 'proposals'), { recursive: true })
  await writeFile(join(stores.meshonalDir, 'steward', 'alice', 'proposals', 'prop-1.json'), JSON.stringify({
    id: 'prop-1', title: '新流程', status: 'pending', createdAt: '2026-11-14T00:00:00.000Z',
    steps: [{ kind: 'command', commandId: 'workflow.create', input: { requirementId, workflowId: 'new-flow' } }],
  }))
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, requirementId))!.reason).toContain('提案等待人工批准')
  await rm(join(stores.meshonalDir, 'steward'), { recursive: true, force: true })
  time.advance(10_001)

  // 在途运行（活进程租约）
  const running = { runId: 'run-live', requirementId, workflowId: 'flow', workflowVersion: '1', status: 'running' as const,
    startedAt: '2026-11-14T00:00:00.000Z', args: {}, expansions: [], nodes: {} }
  await stores.runs.create(running, { id: 'flow', title: '交付流程', version: '1', stages: [], nodes: [] })
  await mkdir(join(stores.meshonalDir, 'runs', running.runId), { recursive: true })
  await writeFile(join(stores.meshonalDir, 'runs', running.runId, 'lease.json'), JSON.stringify({ pid: process.pid, host: hostname() }))
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, requirementId))!.reason).toContain('run-live')
  await stores.runs.save({ ...running, status: 'succeeded', endedAt: '2026-11-14T00:10:00.000Z' })
  time.advance(2_001)

  // 等待人工验收
  const goalRun = { ...running, runId: 'run-goal', status: 'succeeded' as const, endedAt: '2026-11-14T00:10:00.000Z',
    args: { __goal: await goalContext(stores, requirementId) } }
  await stores.runs.create(goalRun, { id: 'flow', title: '交付流程', version: '1', stages: [], nodes: [] })
  const output = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'dist/game.exe' }, content: 'binary',
    kind: 'evidence', author: agent, producedBy: { runId: goalRun.runId, nodeId: 'dev' } })
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, requirementId))!.reason).toContain('等待人工接受交付')

  // 接受后停止
  await acceptGoal(stores, requirementId, { expectedVersion: checked.version }, human)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: false, phase: 'stopped' })
})

it('历史目标（legacy）和暂停的目标都不会调用 Lead', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  await pauseGoalDrive(stores, requirementId, {}, human)
  const legacy = await stores.workspaces.createRequirement({ title: '历史需求' })
  await enableGoalDrive(stores, legacy.id, { note: '历史' }, human)
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, legacy.id))!.reason).toContain('目标尚未建立')
})

it('推进失败进入有限退避，到期后继续；恢复后清空失败计数', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub((call) => { if (call === 1) throw new Error('模型暂时不可用'); return { run: { runId: 'lead-run' }, results: [] } })
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'error', failures: 1 })
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  time.advance(1_001)
  await driver.tick()
  expect(stubLead.calls()).toBe(2)
  expect((await readGoalDrive(stores, requirementId))!).toMatchObject({ failures: 0, stagnant: 1 })
})

it('每小时上限持久生效：到窗口滑出前不调用，滑出后自动继续', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const start = time.now()
  for (let index = 0; index < 12; index++) {
    await appendCheckpoint(stores, {
      requirementId, runId: `lead-${index}`, runKind: 'lead', runStatus: 'succeeded', goalVersion: 1, goalStatus: 'active',
      at: new Date(start - (index + 1) * 1_000).toISOString(), met: [], unmet: ['AC-1'],
    })
  }
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  const waiting = (await readGoalDrive(stores, requirementId))!
  expect(waiting.reason).toContain('每小时上限')
  expect(Date.parse(waiting.nextWakeAt!)).toBe(start - 12_000 + 3_600_000)

  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  time.advance(3_600_000)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('有效预算耗尽等待人工决策；人回答后自动恢复推进，历史预算事件不会永久拦住', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const failed = { runId: 'run-budget', requirementId, workflowId: 'flow', workflowVersion: '1', status: 'failed' as const,
    startedAt: '2026-11-14T00:00:00.000Z', endedAt: '2026-11-14T00:10:00.000Z', args: {}, expansions: [], nodes: {} }
  await stores.runs.create(failed, { id: 'flow', title: '交付流程', version: '1', stages: [], nodes: [] })
  await stores.events.append(failed.runId, { type: 'budget.exhausted', actor: { type: 'system', id: 'engine' },
    data: { budget: { tokens: 1 }, used: { tokens: 1, minutes: 0 }, ratio: 1 } })
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, requirementId))!.reason).toContain('预算已耗尽')

  await stores.events.append(failed.runId, { type: 'human.answered', actor: human, data: { requestId: 'budget-1', decision: 'approve' } })
  time.advance(10_001)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('跨进程租约：活进程持有不抢，死亡进程的 claim 可回收', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  const leaseFile = driveLeaseFile(stores, requirementId)
  await mkdir(join(stores.meshonalDir, 'runs', '.goal-drive'), { recursive: true })

  await writeFile(leaseFile, JSON.stringify({ pid: process.pid, host: hostname() }))
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, requirementId))!.reason).toContain('另一个进程')

  time.advance(2_001)
  await writeFile(leaseFile, JSON.stringify({ pid: 999_999, host: hostname() }))
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('重启后按持久化的 nextWakeAt 恢复；到点前不调用，到点后继续', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const first = stub(() => { throw envFailure() })
  await driverFor(stores, first.lead, time).tick()
  expect(first.calls()).toBe(1)
  const persisted = (await readGoalDrive(stores, requirementId))!

  // 新 driver 实例（模拟重启）在到期前不应重复调用。
  const second = stub()
  const restarted = driverFor(stores, second.lead, time)
  await restarted.tick()
  expect(second.calls()).toBe(0)
  time.advance(Date.parse(persisted.nextWakeAt!) - time.now() + 1)
  await restarted.tick()
  expect(second.calls()).toBe(1)
})

it('Lead 运行时不可用、目标归档时安全等待/停止，不静默丢任务', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const driver = driverFor(stores, undefined, time)
  await driver.tick()
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: true, phase: 'waiting', reason: expect.stringContaining('Lead 运行时尚未就绪') })

  const stubLead = stub()
  await stores.workspaces.updateRequirement(requirementId, { status: 'archived' })
  await driverFor(stores, stubLead.lead, time).tick()
  expect(stubLead.calls()).toBe(0)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ enabled: false, phase: 'stopped', reason: expect.stringContaining('归档') })
})

it('nextWakeAt 未到时不扫描 Lead；运行时写入不递增控制版本', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const record = (await readGoalDrive(stores, requirementId))!
  await saveGoalDriveRuntime(stores, requirementId, { nextWakeAt: new Date(time.now() + 30_000).toISOString() }, { controlVersion: record.version, enabled: true })
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect((await readGoalDrive(stores, requirementId))!.version).toBe(record.version)
  time.advance(30_001)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('真实运行在途时不重复派活，运行完成且目标仍未满足时继续推进', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const running = { runId: 'run-active', requirementId, workflowId: 'flow', workflowVersion: '1', status: 'running' as const,
    startedAt: '2026-11-14T00:00:00.000Z', args: {}, expansions: [], nodes: {} }
  await stores.runs.create(running, { id: 'flow', title: '交付流程', version: '1', stages: [], nodes: [] })
  await mkdir(join(stores.meshonalDir, 'runs', running.runId), { recursive: true })
  await writeFile(join(stores.meshonalDir, 'runs', running.runId, 'lease.json'), JSON.stringify({ pid: process.pid, host: hostname() }))

  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'working', reason: expect.stringContaining('run-active') })
  // 轮询到点后仍在执行：继续等待，不重复派同一任务。
  time.advance(2_001)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)

  await stores.runs.save({ ...running, status: 'succeeded', endedAt: '2026-11-14T00:10:00.000Z' })
  time.advance(2_001)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('Lead 运行时从不可用恢复后自动继续推进，新进展没有丢', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  let current: GoalDriverLead | undefined
  const driver = createGoalDriver({
    stores, getLead: () => current, now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer,
    pollMs: 1_000, cooldownMs: 5_000, failureBaseMs: 1_000, failureMaxMs: 60_000,
  })
  await driver.tick()
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'waiting', reason: expect.stringContaining('Lead 运行时尚未就绪') })

  const stubLead = stub()
  current = stubLead.lead
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  expect(stubLead.seen[0]!.reason).toContain('测试开启')
})

async function addGoal(stores: ProjectStores, title: string): Promise<string> {
  const created = await stores.workspaces.createRequirement({ title })
  const requirement = await stores.workspaces.updateRequirement(created.id, { description: `目标：${title}\n\n- [ ] ${title} 完成` })
  await initializeGoal(stores, requirement)
  await enableGoalDrive(stores, requirement.id, { note: '测试开启' }, human)
  return requirement.id
}

it('活的任务运行（kind=task）占住在途工作，不重复调用 Lead；死亡租约不永停', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const task = { runId: 'run-task-live', requirementId, workflowId: 'task:dev', workflowVersion: '1', status: 'running' as const,
    kind: 'task' as const, startedAt: '2026-11-14T00:00:00.000Z', args: {}, expansions: [], nodes: {} }
  await stores.runs.create(task, { id: 'task:dev', title: '临时任务', version: '1', stages: [], nodes: [] })
  await mkdir(join(stores.meshonalDir, 'runs', task.runId), { recursive: true })
  await writeFile(join(stores.meshonalDir, 'runs', task.runId, 'lease.json'), JSON.stringify({ pid: process.pid, host: hostname() }))

  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'working', reason: expect.stringContaining('run-task-live') })

  await stores.runs.save({ ...task, status: 'succeeded', endedAt: '2026-11-14T00:10:00.000Z' })
  time.advance(2_001)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('中断/死亡 lease 的 task 不算在途，不会被永久挡住', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const task = { runId: 'run-task-dead', requirementId, workflowId: 'task:dev', workflowVersion: '1', status: 'running' as const,
    kind: 'task' as const, startedAt: '2026-11-14T00:00:00.000Z', args: {}, expansions: [], nodes: {} }
  await stores.runs.create(task, { id: 'task:dev', title: '临时任务', version: '1', stages: [], nodes: [] })
  await mkdir(join(stores.meshonalDir, 'runs', task.runId), { recursive: true })
  await writeFile(join(stores.meshonalDir, 'runs', task.runId, 'lease.json'), JSON.stringify({ pid: 999_999, host: hostname() }))

  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
})

it('一个 Goal 的慢模型不阻塞同项目其他 Goal；stop 阻止新回合并等待在途回合收尾', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  let releaseA!: (value: GoalDriverTickResult) => void
  const gate = new Promise<GoalDriverTickResult>((resolve) => { releaseA = resolve })
  const calls = new Map<string, number>()
  const lead: GoalDriverLead = {
    goalTick: async (id) => {
      calls.set(id, (calls.get(id) ?? 0) + 1)
      if (id === requirementId) return gate
      return { run: { runId: `lead-${id}` }, results: [] }
    },
  }
  const driver = driverFor(stores, lead, time)
  const first = driver.tick({ wait: false })
  await vi.waitFor(() => expect(calls.get(requirementId)).toBe(1), { timeout: 5_000 })

  // A 的模型还挂着时，新开启的 B 仍能被项目扫描到并推进。
  const b = await addGoal(stores, 'Goal B')
  await driver.tick({ wait: false })
  await vi.waitFor(() => expect(calls.get(b)).toBe(1), { timeout: 5_000 })
  expect(calls.get(requirementId)).toBe(1)

  // stop 后不再开启新回合，并且要等在途的 A 收尾；stop 期间的 wake 不能补派。
  const stopping = driver.stop()
  driver.wake()
  releaseA({ run: { runId: 'lead-a' }, results: [] })
  await stopping
  await first
  expect(calls.get(requirementId)).toBe(1)

  const c = await addGoal(stores, 'Goal C')
  driver.wake()
  time.advance(60_000)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(calls.get(c) ?? 0).toBe(0)
})

it('慢回合期间结束的运行不会漏掉，也不被冷却拖住，回合结束后立即再叫', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  let release!: (value: GoalDriverTickResult) => void
  const gate = new Promise<GoalDriverTickResult>((resolve) => { release = resolve })
  let calls = 0
  const driver = driverFor(stores, { goalTick: async () => { calls += 1; return calls === 1 ? gate : { run: { runId: `lead-${calls}` }, results: [] } } }, time)
  void driver.tick({ wait: false })
  await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 })
  await workRun(stores, requirementId, 'run-during', 'succeeded')
  await stores.runs.save({ ...(await stores.runs.get('run-during'))!, endedAt: new Date(time.now() + 1).toISOString() })
  driver.wake(requirementId)
  release({ run: { runId: 'lead-1' }, results: [{ action: 'cancel_run', ok: true, message: '已取消' }] })
  await driver.drain()
  expect(calls).toBe(2)
})

it('连续同类环境失败打开熔断；持久化重载和强制唤醒都不绕过冷却，冷却后半开探测成功清除', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub(() => { throw envFailure() })
  const driver = driverFor(stores, stubLead.lead, time)
  await openCircuit(driver, time)
  expect(stubLead.calls()).toBe(3)
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toMatchObject({ kind: '服务暂不可用', count: 3, probes: 0, cooldownMs: 30_000 })
  expect(record.circuit?.openedAt).toBeTruthy()
  expect(Date.parse(record.nextWakeAt!)).toBe(time.now() + 30_000)
  expect(driveView(record).reason).toContain('没跑成（服务暂不可用），先停一阵再试')

  // 模拟进程重启：新 driver 仍读持久熔断；自动与强制唤醒都不能在冷却前调用 Lead。
  const restartedLead = stub()
  const restarted = driverFor(stores, restartedLead.lead, time)
  await restarted.tick()
  expect(restartedLead.calls()).toBe(0)
  restarted.wake(requirementId)
  await restarted.tick()
  expect(restartedLead.calls()).toBe(0)
  restarted.wake()
  await restarted.tick()
  expect(restartedLead.calls()).toBe(0)

  // 冷却到点只放一次半开探测；成功后清熔断和失败计数。
  time.advance(30_001)
  await restarted.tick()
  expect(restartedLead.calls()).toBe(1)
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toBeUndefined()
  expect(record.failures).toBe(0)
})

it('人工重配置 Lead 选择器后清除旧熔断并立即重试；相同身份的重启不重置', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  let calls = 0
  const failing: GoalDriverLead = { selectorIdentity: () => 'chain-a', goalTick: async () => { calls += 1; throw envFailure() } }
  const driver = driverFor(stores, failing, time)
  await openCircuit(driver, time)
  expect((await readGoalDrive(stores, requirementId))!.circuit?.selector).toBe('chain-a')

  const same = { selectorIdentity: () => 'chain-a', goalTick: async () => { calls += 1; return { results: [] } } }
  await driverFor(stores, same, time).tick()
  expect(calls).toBe(3)

  const changed = { selectorIdentity: () => 'chain-b', goalTick: async () => { calls += 1; return { results: [] } } }
  await driverFor(stores, changed, time).tick()
  expect(calls).toBe(4)
  expect((await readGoalDrive(stores, requirementId))!.circuit).toBeUndefined()
})

it('半开探测失败继续熔断并翻倍冷却，达到上限后不再增长', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub(() => { throw envFailure('调用超时') })
  const driver = driverFor(stores, stubLead.lead, time)
  await openCircuit(driver, time)

  time.advance(30_001)
  await driver.tick()
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toMatchObject({ kind: '调用超时', count: 4, probes: 1, cooldownMs: 60_000 })
  expect(Date.parse(record.circuit!.retryAt!)).toBe(time.now() + 60_000)

  time.advance(60_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toMatchObject({ count: 5, probes: 2, cooldownMs: 120_000 })

  time.advance(120_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toMatchObject({ count: 6, probes: 3, cooldownMs: 120_000 })
})

it('非环境业务失败不触发熔断；连着 3 次没跑成就停下等人，点继续再试一次', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub(() => { throw new Error('产物缺少验收证据') })
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  time.advance(1_001)
  await driver.tick()
  time.advance(2_001)
  await driver.tick()
  const record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit?.openedAt).toBeUndefined()
  expect(record).toMatchObject({ phase: 'blocked', failures: 3, reason: 'Lead 连着 3 回合没跑成，先停下等你看：产物缺少验收证据' })
  await driver.stop()
  const reloaded = driverFor(stores, stubLead.lead, time)
  time.advance(86_400_000)
  await reloaded.tick()
  expect(stubLead.calls()).toBe(3)
  await resumeGoalDrive(stores, requirementId, {}, human)
  await reloaded.tick()
  expect(stubLead.calls()).toBe(4)
  expect(await readGoalDrive(stores, requirementId)).toMatchObject({ phase: 'error', failures: 1, circuit: { fingerprint: 'business', count: 0 } })
})

it('历史 failures=33 的旧记录迁移为保守熔断，不重放失败风暴', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const initial = (await readGoalDrive(stores, requirementId))!
  await saveGoalDriveRuntime(stores, requirementId, { failures: 33, reason: 'Lead 回合失败：服务暂不可用', nextWakeAt: new Date(time.now()).toISOString() },
    { controlVersion: initial.version, enabled: true })
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toMatchObject({ fingerprint: '服务暂不可用', kind: '服务暂不可用', count: 33, probes: 0, cooldownMs: 30_000 })
  expect(Date.parse(record.nextWakeAt!)).toBe(time.now() + 30_000)
  expect(driveView(record).reason).toContain('没跑成（服务暂不可用），先停一阵再试')

  driver.wake(requirementId)
  await driver.tick()
  expect(stubLead.calls()).toBe(0)
  time.advance(30_001)
  await driver.tick()
  expect(stubLead.calls()).toBe(1)
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toBeUndefined()
})

it('人暂停/恢复是明确的熔断重置；在途失败不会写回暂停记录', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub(() => { throw envFailure() })
  const driver = driverFor(stores, stubLead.lead, time)
  await openCircuit(driver, time)
  expect((await readGoalDrive(stores, requirementId))!.circuit).toBeTruthy()

  await pauseGoalDrive(stores, requirementId, {}, human)
  await resumeGoalDrive(stores, requirementId, {}, human)
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record).toMatchObject({ enabled: true, failures: 0 })
  expect(record.circuit).toBeUndefined()

  // 在途回合失败期间人暂停：旧回合的失败不能覆盖暂停，也不能在暂停记录上打开熔断。
  let reject!: (error: unknown) => void
  const gate = new Promise<GoalDriverTickResult>((_, reject_) => { reject = reject_ })
  let calls = 0
  const slow: GoalDriverLead = { goalTick: async () => { calls += 1; return gate } }
  const racing = driverFor(stores, slow, time)
  const running = racing.tick()
  await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 })
  await pauseGoalDrive(stores, requirementId, {}, human)
  reject(envFailure())
  await running
  record = (await readGoalDrive(stores, requirementId))!
  expect(record).toMatchObject({ enabled: false, phase: 'paused' })
  expect(record.circuit).toBeUndefined()
})

it('长期停滞按已结算成功工作运行计数：同一运行不重复，失败/取消不计入', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  for (let index = 0; index < 5; index++) await workRun(stores, requirementId, `run-${index}`, 'succeeded')
  await workRun(stores, requirementId, 'run-failed', 'failed')
  await workRun(stores, requirementId, 'run-cancelled', 'cancelled')

  await driver.tick()
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation).toMatchObject({ completedWorkRuns: 5, metRequired: [] })
  expect(record.observation?.observed).toHaveLength(7)
  expect(record.observation?.diagnostic).toBeUndefined()

  // 同一批已结算运行不重复计数。
  time.advance(2_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(5)
  expect(record.observation?.observed).toHaveLength(7)

  // 第 6 个成功运行达到阈值：持续提示，而不是被本轮派发成功清空。
  await workRun(stores, requirementId, 'run-5', 'succeeded')
  time.advance(2_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(6)
  expect(record.observation?.diagnostic).toContain('6 个成功完成')
  expect(driveView(record).reason).toContain('6 个成功完成')
})

it('仅登记证据不关闭验收项，不重置长期停滞；真实验收推进才重置', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  const goalRun = {
    runId: 'run-producer', requirementId, workflowId: 'task:dev', workflowVersion: '1', status: 'succeeded' as const,
    kind: 'task' as const, startedAt: '2026-11-14T00:00:00.000Z', endedAt: '2026-11-14T00:10:00.000Z',
    args: { __goal: await goalContext(stores, requirementId) }, expansions: [], nodes: {},
  }
  await stores.runs.create(goalRun, { id: 'task:dev', title: '临时任务', version: '1', stages: [], nodes: [] })
  const output = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'dist/game.exe' }, content: 'binary',
    kind: 'evidence', author: agent, producedBy: { runId: goalRun.runId, nodeId: 'dev' } })
  for (let index = 0; index < 5; index++) await workRun(stores, requirementId, `run-${index}`, 'succeeded')

  await driver.tick()
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(6)

  // 只登记证据、不声明完成：验收项仍 pending，计数不重置。
  await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  time.advance(2_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(6)
  expect(record.observation?.metRequired).toEqual([])

  // 真实验收推进：计数归零并记录原因。
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  time.advance(2_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(0)
  expect(record.observation?.resetReason).toContain('必选验收')
  expect(record.observation?.metRequired).toEqual(['AC-1'])
  expect(record.observation?.diagnostic).toBeUndefined()
})

it('在途运行不推进观测；部分目标暂停保留计数，全部接受清除停滞', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const stubLead = stub()
  const driver = driverFor(stores, stubLead.lead, time)
  for (let index = 0; index < 5; index++) await workRun(stores, requirementId, `run-${index}`, 'succeeded')
  await workRun(stores, requirementId, 'run-live', 'running')

  await driver.tick()
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(5)
  expect(record.observation?.observed).not.toContain('run-live')
  expect(record.phase).toBe('working')

  // 在途运行不结算就不推进计数。
  time.advance(2_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(5)

  const running = (await stores.runs.get('run-live'))!
  await stores.runs.save({ ...running, status: 'succeeded', endedAt: '2026-11-14T00:20:00.000Z',
    args: { __goal: await goalContext(stores, requirementId) } })
  time.advance(2_001)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(6)

  await pauseGoalDrive(stores, requirementId, {}, human)
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(6)

  // 全部被接受时清除停滞，接受状态本身不被后台改写。
  const producer = (await stores.runs.get('run-live'))!
  const output = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'dist/game.exe' }, content: 'binary',
    kind: 'evidence', author: agent, producedBy: { runId: producer.runId, nodeId: 'dev' } })
  await resumeGoalDrive(stores, requirementId, {}, human)
  const checked = await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: output.path, version: output.version }, agent)
  await acceptGoal(stores, requirementId, { expectedVersion: checked.version }, human)
  await driver.tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation?.completedWorkRuns).toBe(0)
  expect(record.observation?.diagnostic).toBeUndefined()
})

it('超过观测 ID 上限的历史工作窗口不会在重复扫描/重载后回计；只计新结算工作', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const lead = stub()
  const driver = driverFor(stores, lead.lead, time)
  for (let i = 0; i < 107; i++) await workRun(stores, requirementId, `run-${String(i).padStart(3, '0')}`, 'succeeded')
  await driver.tick()
  const initial = (await readGoalDrive(stores, requirementId))!.observation!
  expect(initial.observed).toHaveLength(100)
  expect(initial.completedWorkRuns).toBe(100)
  for (let i = 0; i < 3; i++) await driver.tick()
  await driver.stop()
  const reloaded = driverFor(stores, lead.lead, time)
  await reloaded.tick()
  expect((await readGoalDrive(stores, requirementId))!.observation?.completedWorkRuns).toBe(100)
  await workRun(stores, requirementId, 'run-late-completion', 'succeeded')
  const late = (await stores.runs.get('run-late-completion'))!
  late.startedAt = '2026-11-01T00:00:00.000Z'
  late.endedAt = '2026-11-15T00:00:00.000Z'
  await stores.runs.save(late)
  await reloaded.tick()
  await reloaded.tick()
  const current = (await readGoalDrive(stores, requirementId))!.observation!
  expect(current.completedWorkRuns).toBe(101)
  expect(current.observed).toHaveLength(100)
  expect(current.observed).toContain(late.runId)
})

it('验收失效/回退及同项重新关闭不重置停滞', async () => {
  const { stores, requirementId } = await setup()
  await updateGoal(stores, requirementId, { criteria: [
    { id: 'AC-1', text: '客户端可启动', required: true }, { text: '启动集成', required: true },
  ] }, human)
  const time = clock()
  const driver = driverFor(stores, stub().lead, time)
  await workRun(stores, requirementId, 'run-proof', 'succeeded')
  const proof = (await stores.runs.get('run-proof'))!
  proof.args.__goal = await goalContext(stores, requirementId)
  await stores.runs.save(proof)
  const ref = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'proof.txt' }, content: '验证记录', kind: 'evidence',
    author: agent, producedBy: { runId: proof.runId, nodeId: 'dev' } })
  await driver.tick()
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: ref.path, version: ref.version }, agent)
  await driver.tick()
  expect((await readGoalDrive(stores, requirementId))?.observation?.completedWorkRuns).toBe(0)
  for (let i = 0; i < 6; i++) await workRun(stores, requirementId, `run-extra-${i}`, 'succeeded')
  await driver.tick()
  expect((await readGoalDrive(stores, requirementId))?.observation?.completedWorkRuns).toBe(6)
  await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', complete: false, note: '旧证据失效，恢复 pending' }, agent)
  await driver.tick()
  let obs = (await readGoalDrive(stores, requirementId))!.observation!
  expect(obs.completedWorkRuns).toBe(6)
  expect(obs.metRequired).toEqual([])
  expect(obs.closedRequired).toEqual(['AC-1'])
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: ref.path, version: ref.version }, agent)
  await driver.tick()
  obs = (await readGoalDrive(stores, requirementId))!.observation!
  expect(obs.completedWorkRuns).toBe(6)
  expect(obs.diagnostic).toContain('6 个成功完成')
})

it('半开失败类别变化时更新指纹/类别并从 1 计连续次数，保留开窗和增加冷却', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const lead = stub((call) => { throw envFailure(call <= 3 ? '服务暂不可用' : '额度用完或被限流') })
  const driver = driverFor(stores, lead.lead, time)
  await openCircuit(driver, time)
  time.advance(30_001)
  await driver.tick()
  const record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toMatchObject({ kind: '额度用完或被限流', fingerprint: '额度用完或被限流', count: 1, probes: 1, cooldownMs: 60_000 })
  expect(record.circuit?.openedAt).toBeTruthy()
  expect(record.reason).toContain('额度用完或被限流')
  driver.wake(requirementId)
  await driver.tick()
  expect(lead.calls()).toBe(4)
})

it('额度失败带恢复时间时首错即熔断到恢复时间，到点半开探测成功后续跑', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const resetAt = time.now() + 2 * 3_600_000
  const lead = stub((call) => {
    if (call === 1) throw new LeadTurnError('Lead 回合失败：额度用完或被限流', '额度用完或被限流', resetAt)
    return { results: [{ action: 'dispatch_task', ok: true, message: '已派发' }] }
  })
  const driver = driverFor(stores, lead.lead, time)
  await driver.tick()
  const record = (await readGoalDrive(stores, requirementId))!
  expect(record.circuit).toMatchObject({ kind: '额度用完或被限流', count: 1, probes: 0, retryAt: new Date(resetAt + 60_000).toISOString() })
  expect(record.nextWakeAt).toBe(new Date(resetAt + 60_000).toISOString())
  expect(record.reason).toMatch(/^额度用完或被限流，预计 \d+月\d+日 \d\d:\d\d 恢复，到点自动接着做$/)

  time.advance(3_600_000)
  driver.wake(requirementId)
  await driver.tick()
  expect(lead.calls()).toBe(1)

  time.advance(3_600_000 + 60_001)
  await driver.tick()
  expect(lead.calls()).toBe(2)
  expect((await readGoalDrive(stores, requirementId))!.circuit).toBeUndefined()
})

it('租约取得前其他进程延长熔断，拿租约重读后仍不调用 Lead', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const lead = stub(() => { throw envFailure() })
  const driver = driverFor(stores, lead.lead, time)
  await openCircuit(driver, time)
  time.advance(30_001)
  const acquire = driveApi.acquireGoalDriveLease
  const spy = vi.spyOn(driveApi, 'acquireGoalDriveLease').mockImplementation(async (...args) => {
    const record = (await readGoalDrive(stores, requirementId))!
    await saveGoalDriveRuntime(stores, requirementId, { circuit: { ...record.circuit!, retryAt: new Date(time.now() + 60_000).toISOString(), cooldownMs: 60_000 },
      nextWakeAt: new Date(time.now() + 60_000).toISOString() }, { controlVersion: record.version, enabled: true })
    return acquire(...args)
  })
  try {
    driver.wake(requirementId)
    await driver.tick()
    expect(spy).toHaveBeenCalledOnce()
    expect(lead.calls()).toBe(3)
    expect(Date.parse((await readGoalDrive(stores, requirementId))!.circuit!.retryAt!)).toBe(time.now() + 60_000)
  } finally { spy.mockRestore() }
})

it('旧业务失败次数没有环境证据时不迁移成环境熔断', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const record = (await readGoalDrive(stores, requirementId))!
  await saveGoalDriveRuntime(stores, requirementId, { failures: 33, reason: '产物缺少验收证据' }, { controlVersion: record.version, enabled: true })
  const lead = stub(() => { throw new Error('产物缺少验收证据') })
  await driverFor(stores, lead.lead, time).tick()
  expect(lead.calls()).toBe(1)
  expect((await readGoalDrive(stores, requirementId))?.circuit).toMatchObject({ fingerprint: 'business', count: 0 })
})

it('全部必选已满足时隐藏并清除历史停滞：新观测、重载和已暂停均不显示 100% 停滞', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  for (let i = 0; i < 7; i++) await workRun(stores, requirementId, `run-fulfilled-${i}`, 'succeeded')
  const ref = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'verified.txt' }, content: '有效证明', kind: 'evidence', author: human, reason: '验证' })
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: ref.path, version: ref.version }, human)
  const requirement = (await stores.workspaces.getRequirement(requirementId))!
  const driver = driverFor(stores, stub().lead, time)
  await driver.tick()
  let record = (await readGoalDrive(stores, requirementId))!
  expect(record.observation).toMatchObject({ completedWorkRuns: 0 })
  expect(record.observation?.observed).toHaveLength(7)
  expect(record.observation?.diagnostic).toBeUndefined()
  expect(record.reason).toContain('等待人工接受')
  // 模拟旧 sidecar：读模型即时隐藏旧文字；人随后暂停，扫描仍持久清理但不改变暂停意图。
  await saveGoalDriveRuntime(stores, requirementId, { observation: { ...record.observation!, completedWorkRuns: 100,
    diagnostic: '已连续 100 个工作运行，但没有新的必选验收项闭环' } }, { controlVersion: record.version, enabled: true })
  const before = await readGoalView(stores, requirement)
  expect(before.completion.percent).toBe(100)
  expect(before.drive.observation?.completedWorkRuns).toBe(0)
  expect(before.drive.reason).not.toContain('没有新的必选验收项闭环')
  await pauseGoalDrive(stores, requirementId, {}, human)
  await driver.stop()
  await driverFor(stores, stub().lead, time).tick()
  record = (await readGoalDrive(stores, requirementId))!
  expect(record).toMatchObject({ enabled: false, phase: 'paused' })
  expect(record.observation?.completedWorkRuns).toBe(0)
  expect(record.observation?.diagnostic).toBeUndefined()
})

it('部分目标重新验证：新精确 path/version/hash 才清零，相同证据重闭合和证据登记不清零', async () => {
  const { stores, requirementId } = await setup()
  await updateGoal(stores, requirementId, { criteria: [
    { id: 'AC-1', text: '客户端可启动', required: true }, { text: '启动集成', required: true },
  ] }, human)
  const time = clock()
  const driver = driverFor(stores, stub().lead, time)
  const write = (path: string, content: string) => stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path }, content, kind: 'evidence', author: human, reason: '真实验证' })
  const first = await write('proof.txt', '第一版验证')
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: first.path, version: first.version }, human)
  await driver.tick()
  const addWork = async (start: number) => {
    for (let i = start; i < start + 6; i++) await workRun(stores, requirementId, `run-revalidate-${i}`, 'succeeded')
    await driver.tick()
    expect((await readGoalDrive(stores, requirementId))!.observation?.completedWorkRuns).toBe(6)
  }
  await addWork(0)
  await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', complete: false, note: '重新核查' }, human)
  await driver.tick()
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: first.path, version: first.version }, human)
  await driver.tick()
  expect((await readGoalDrive(stores, requirementId))!.observation?.completedWorkRuns).toBe(6)
  const second = await write('proof.txt', '第二版有效验证')
  // 旧记录尚无明确验证标记时，也不能把补证据当成重新验证。
  const legacy = (await readGoalDrive(stores, requirementId))!
  delete legacy.checkedProofs
  await writeFile(join(stores.meshonalDir, 'goals', `${requirementId}.drive.json`), JSON.stringify(legacy))
  // 原项仍 met 时只追加证据，也不能把这次登记冒充明确重新验证。
  await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', path: second.path, version: second.version }, human)
  await driver.tick()
  expect((await readGoalDrive(stores, requirementId))!.observation?.completedWorkRuns).toBe(6)
  await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', complete: false, note: '旧证明不再充分' }, human)
  await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', path: second.path, version: second.version }, human)
  await driver.tick()
  expect((await readGoalDrive(stores, requirementId))!.observation?.completedWorkRuns).toBe(6)
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: second.path, version: second.version }, human)
  await driver.tick()
  let obs = (await readGoalDrive(stores, requirementId))!.observation!
  expect(obs.completedWorkRuns).toBe(0)
  expect(obs.verifiedProofs!['AC-1']).toHaveLength(2)
  // 重启后恢复第一版已看过的证据不伪装成新进展；新的验证路径可以形成新进展。
  await driver.stop()
  const reloaded = driverFor(stores, stub().lead, time)
  for (let i = 6; i < 12; i++) await workRun(stores, requirementId, `run-revalidate-${i}`, 'succeeded')
  await reloaded.tick()
  const other = await write('new-proof.txt', '第三次真实验证')
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: other.path, version: other.version }, human)
  await reloaded.tick()
  obs = (await readGoalDrive(stores, requirementId))!.observation!
  expect(obs.completedWorkRuns).toBe(0)
  expect(obs.verifiedProofs!['AC-1']).toHaveLength(3)
})

it('重新打开的目标恢复全部有效证据时清除此前停滞且不自动接受目标', async () => {
  const { stores, requirementId } = await setup()
  const time = clock()
  const driver = driverFor(stores, stub().lead, time)
  const ref = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'restore-proof.txt' }, content: '可恢复的证明', kind: 'evidence', author: human, reason: '验证' })
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: ref.path, version: ref.version }, human)
  await driver.tick()
  await recordGoalProgress(stores, requirementId, { criterionId: 'AC-1', complete: false, note: '复核证明' }, human)
  for (let i = 0; i < 6; i++) await workRun(stores, requirementId, `run-reopened-${i}`, 'succeeded')
  await driver.tick()
  expect((await readGoalDrive(stores, requirementId))!.observation?.completedWorkRuns).toBe(6)
  await checkEvidence(stores, requirementId, { criterionId: 'AC-1', path: ref.path, version: ref.version }, human)
  const view = await readGoalView(stores, (await stores.workspaces.getRequirement(requirementId))!)
  expect(view.status).toBe('awaiting_acceptance')
  expect(view.drive.observation?.diagnostic).toBeUndefined()
  await driver.tick()
  expect((await readGoalDrive(stores, requirementId))!.observation?.completedWorkRuns).toBe(0)
})
