import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { agent } from '../dsl.js'
import { initProject } from '../store/project.js'
import type { AgentProfile, EventPayloads, HarnessAdapter, HarnessResult, NodeDef, WorkflowDefinition } from '../types.js'
import { listHarnessHealth } from './harness-circuit.js'
import { harnessEnvFailure } from './harness-failure.js'
import { createEngine } from './index.js'
import { writeCachedQuotaSnapshot } from './quota-guard.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
const expired = 'Claude Code：Failed to authenticate: OAuth session expired and could not be refreshed\nProcess exited with code 1'
const workflow = (nodes: NodeDef[]): WorkflowDefinition => ({ id: 'fallback', title: '降级', version: '1', stages: [], nodes })
async function fixture(first: () => Promise<HarnessResult>, second: () => Promise<HarnessResult> = async () => ({ ok: true, finalText: '接手完成' })) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-harness-fallback-')); roots.push(root)
  const stores = await initProject(root)
  // 这里的用例看的是报错和切换；等额度恢复另有用例
  stores.config.scheduling = { resetWaitMinutes: 0 }
  const requirementId = (await stores.workspaces.createRequirement({ title: '降级' })).id
  const calls: string[] = []
  const adapter = (id: string, run: () => Promise<HarnessResult>): HarnessAdapter => ({ id, displayName: id, available: async () => ({ ok: true }),
    run: async () => { calls.push(id); return run() } })
  const profile: AgentProfile = { role: 'pm', title: '产品', description: '', instructions: '', skills: [], writeScope: ['**'],
    harness: { harness: 'claude-code', fallback: [{ harness: 'codex' }] } }
  const deps = { stores, profiles: { pm: profile }, harnesses: { 'claude-code': adapter('claude-code', first), codex: adapter('codex', second) }, knowledge: [] }
  return { stores, requirementId, deps, calls }
}

it('调用期认证失败按角色 fallback 链切到下一个 harness，并在事件里写明原因', async () => {
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired, exitCode: 1 }))
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '需求说明', role: 'pm', prompt: '写 spec' })]) })
  expect(state.status).toBe('succeeded')
  expect(f.calls).toEqual(['claude-code', 'codex'])
  const logs = (await f.stores.events.read(state.runId, { types: ['log'] })).map((event) => (event.data as EventPayloads['log']).message)
  expect(logs).toContainEqual(expect.stringMatching(/^切换 harness → codex：claude-code 登录或认证失败：.*OAuth session expired/))
  const starts = (await f.stores.events.read(state.runId, { types: ['invocation.started'] })).map((event) => event.data as EventPayloads['invocation.started'])
  expect(starts.map((start) => [start.harness, start.fallbackIndex])).toEqual([['claude-code', 0], ['codex', 1]])
  const ends = (await f.stores.events.read(state.runId, { types: ['invocation.finished'] })).map((event) => (event.data as EventPayloads['invocation.finished']).outcome)
  expect(ends).toEqual(['error', 'ok'])
})

it('进程启动失败（adapter 抛错）同样切换', async () => {
  const f = await fixture(async () => { throw new Error('Process error: spawn claude ENOENT') })
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.status).toBe('succeeded')
  expect(f.calls).toEqual(['claude-code', 'codex'])
})

it('角色 fallback 链继续跳过不可用候选，第三个 harness 接手', async () => {
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired }))
  f.deps.profiles.pm!.harness.fallback!.push({ harness: 'third' })
  f.deps.harnesses.codex!.available = async () => ({ ok: false, reason: 'codex 未安装' })
  Object.assign(f.deps.harnesses, { third: { id: 'third', displayName: '第三候选', available: async () => ({ ok: true }),
    run: async () => { f.calls.push('third'); return { ok: true, finalText: '完成' } } } })
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.status).toBe('succeeded')
  expect(f.calls).toEqual(['claude-code', 'third'])
  const logs = (await f.stores.events.read(state.runId, { types: ['log'] })).map((event) => (event.data as EventPayloads['log']).message)
  expect(logs).toContain('切换 harness → third：codex 未安装')
})

it('事件持久化失败即使含认证字样也不能当成 harness 环境失败切换', async () => {
  const f = await fixture(async () => ({ ok: true, finalText: '完成' }))
  const run = f.deps.harnesses['claude-code']!.run
  f.deps.harnesses['claude-code']!.run = async (request, onEvent) => {
    onEvent({ type: 'message', role: 'assistant', text: '完成' })
    return run(request, onEvent)
  }
  const append = f.stores.events.append.bind(f.stores.events)
  vi.spyOn(f.stores.events, 'append').mockImplementation(async (runId, event) => {
    if (event.type === 'harness.message' && event.data.role === 'assistant') throw new Error('OAuth 审计消息写入失败')
    return append(runId, event)
  })
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.status).toBe('failed')
  expect(f.calls).toEqual(['claude-code'])
})

it('fallback 链的调用用量累加到节点，不丢掉失败调用的用量', async () => {
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired, usage: { inputTokens: 10, outputTokens: 2 } }),
    async () => ({ ok: true, finalText: '完成', usage: { inputTokens: 20, outputTokens: 3 } }))
  for (const harness of Object.values(f.deps.harnesses)) harness.capabilities = { usage: true }
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.nodes.spec!.usage).toMatchObject({ inputTokens: 30, outputTokens: 5 })
})

it('业务失败与完成标准不满足不换 harness', async () => {
  const business = await fixture(async () => ({ ok: false, finalText: '', error: '用例 TC-1 未通过：expected OAuth session expired, got success\nProcess exited with code 1', exitCode: 1 }))
  const failed = await createEngine(business.deps).start({ requirementId: business.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(failed.nodes.spec).toMatchObject({ status: 'failed', error: expect.stringContaining('TC-1 未通过') })
  expect(business.calls).toEqual(['claude-code'])

  const unmet = await fixture(async () => ({ ok: true, finalText: '', structured: { checks: [{ id: 'c1', criterion: '有证据', pass: false }] } }))
  const state = await createEngine(unmet.deps).start({ requirementId: unmet.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '', completion: ['有证据'] })]) })
  expect(state.nodes.spec).toMatchObject({ status: 'failed', error: expect.stringContaining('完成标准未满足') })
  expect(unmet.calls).toEqual(['claude-code'])
})

it('限流时按配置的间隔原地等待后重试整条链，恢复后节点照常成功', async () => {
  const limited = '{"type":"error","message":"Reconnecting... 5/5 (stream disconnected before completion: Concurrency limit exceeded for user, please retry later)"}'
  let codexCalls = 0
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired }),
    async () => ++codexCalls < 3 ? { ok: false, finalText: '', error: limited } : { ok: true, finalText: '恢复后完成' })
  f.stores.config.retry = { transientBackoffMs: [1, 1] }
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.status).toBe('succeeded')
  expect(codexCalls).toBe(3)
  expect(state.nodes.spec!.attempts).toBe(1)
  const logs = (await f.stores.events.read(state.runId, { types: ['log'] })).map((event) => (event.data as EventPayloads['log']).message)
  expect(logs.filter((message) => message.startsWith('额度用完或被限流，1 秒后重试'))).toHaveLength(2)
})

it('等待次数用完仍被限流才判节点失败；没配间隔时不等待', async () => {
  const limited = async () => ({ ok: false as const, finalText: '', error: 'HTTP 429 rate_limit' })
  const waited = await fixture(async () => ({ ok: false, finalText: '', error: expired }), limited)
  waited.stores.config.retry = { transientBackoffMs: [1] }
  const failed = await createEngine(waited.deps).start({ requirementId: waited.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(failed.nodes.spec).toMatchObject({ status: 'failed', error: expect.stringContaining('codex 额度用完或被限流：HTTP 429 rate_limit') })
  expect(waited.calls.filter((id) => id === 'codex')).toHaveLength(2)

  const immediate = await fixture(async () => ({ ok: false, finalText: '', error: expired }), limited)
  await createEngine(immediate.deps).start({ requirementId: immediate.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(immediate.calls.filter((id) => id === 'codex')).toHaveLength(1)
})

it('整条链都是环境问题时报出每一环的原因和处理建议', async () => {
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired }), async () => ({ ok: false, finalText: '', error: 'HTTP 429 rate_limit' }))
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.nodes.spec!.status).toBe('failed')
  expect(state.nodes.spec!.error).toMatch(/^claude-code 登录或认证失败：.*；codex 额度用完或被限流：HTTP 429 rate_limit\n处理建议：/s)
  expect(f.calls).toEqual(['claude-code', 'codex'])
})

it.each([
  [expired, '登录或认证失败'], ['HTTP 401 ACCOUNT_SIGN_IN_REQUIRED Sign in', '登录或认证失败'], ['Claude Code provider missing API key environment variable: KEY', '登录或认证失败'],
  ['You do not have a valid license of this product. Please contact your administrator to request a license. (#3501)', '登录或认证失败'],
  ['Eligibility check failed: Your current account is not eligible, because it is not currently available in your location.', '登录或认证失败'],
  ['断言失败：user is not eligible for this coupon', undefined],
  ['HTTP 429 rate_limit', '额度用完或被限流'], ['503 unavailable', '服务暂不可用'],
  ['{"type":"error","message":"Reconnecting... 5/5 (stream disconnected before completion: Concurrency limit exceeded for user, please retry later)"}', '额度用完或被限流'],
  ['stream disconnected before completion: error sending request', '服务连接中断'], ['Process error: spawn codex EACCES', '进程启动失败'], ['Process timeout after 1000ms', '调用超时'],
  ['用例 TC-1 未通过\nProcess exited with code 1', undefined], ['assign in order failed', undefined], ['写权限越界：src/a.ts', undefined],
  ['prompt is too long: 210000 tokens > 200000 maximum', undefined],
  ["This model's maximum context length is 128000 tokens; rate limits apply per request", undefined],
  ['上下文超长，请压缩后重试', undefined],
  ['ACP 进程提前退出（71），请检查 agent 登录和运行环境', 'Agent 进程退出'], ['ACP 进程提前退出（1），报错显示登录或认证失败，请检查 agent 登录和运行环境', '登录或认证失败'],
  ['ACP 进程启动失败（ENOENT），请检查可执行文件是否已安装、命令路径是否正确', '进程启动失败'], ['ACP 输入管道关闭，请检查 agent 是否已退出', 'Agent 进程退出'],
  ['没有在线且支持 claude-code mac 的远端设备', '远端设备不可用'], ['等待远端设备 mac-1 结果超时', '远端设备不可用'],
  ['原会话所在远端设备 mac-1 离线或不支持 codex，无法继续原会话', '远端设备不可用'],
  ['远端设备 mac-1 执行失败', '远端设备执行失败'], ['远端设备 mac-1 执行失败\nHTTP 429 rate_limit', '额度用完或被限流'], ['远端设备 mac-1 执行失败\n用例 TC-1 未通过', undefined],
])('环境类失败识别：%s', (message, kind) => {
  expect(harnessEnvFailure(message)).toBe(kind)
})

const logsOf = async (f: Awaited<ReturnType<typeof fixture>>, runId: string) =>
  (await f.stores.events.read(runId, { types: ['log'] })).map((event) => (event.data as EventPayloads['log']).message)

it('厂商给了恢复时间时按它等，不按固定间隔；恢复后节点照常成功', async () => {
  let codexCalls = 0
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired }),
    async () => ++codexCalls < 2 ? { ok: false, finalText: '', error: 'Rate limit reached. Please try again in 6ms.' } : { ok: true, finalText: '恢复后完成' })
  // 固定间隔设成 10 分钟：如果没按恢复时间等，这个用例会超时
  f.stores.config.retry = { transientBackoffMs: [600_000] }
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.status).toBe('succeeded')
  expect(codexCalls).toBe(2)
  expect(await logsOf(f, state.runId)).toContainEqual(expect.stringMatching(/^额度用完或被限流，预计 .*恢复（.*），\d+ 秒后重试（第 1\/1 次）/))
})

it('恢复时间超出最长等待时不在节点里干等，报错写明预计几点恢复', async () => {
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired }),
    async () => ({ ok: false, finalText: '', error: "You've hit your usage limit. Upgrade to Pro or try again in 2 hours." }))
  f.stores.config.retry = { transientBackoffMs: [1] }
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.nodes.spec!.status).toBe('failed')
  expect(f.calls).toEqual(['claude-code', 'codex'])
  expect(state.nodes.spec!.error).toMatch(/codex 额度用完或被限流（预计 .*恢复（.*Z））：You've hit/)
  expect(state.nodes.spec!.error).toMatch(/\n处理建议：预计 .*恢复（.*Z）；稍后重试/)
})

it('厂商说了几点恢复的 harness 首错即熔断，排在链尾也跳过，不再重打', async () => {
  const limited = (hours: number) => async () => ({ ok: false as const, finalText: '', error: `usage limit reached, try again in ${hours} hours` })
  const f = await fixture(limited(2), limited(3))
  const run = () => createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect((await run()).nodes.spec!.status).toBe('failed')
  expect(f.calls).toEqual(['claude-code', 'codex'])
  const health = await listHarnessHealth(f.stores.meshonalDir)
  expect(health.map((entry) => [entry.harness, entry.state, entry.consecutiveFailures, entry.resetSource])).toEqual([
    ['claude-code', 'open', 1, 'message'], ['codex', 'open', 1, 'message']])
  expect(Date.parse(health[0]!.openUntil!) - Date.parse(health[0]!.resetAt!)).toBe(60_000)

  const second = await run()
  expect(f.calls).toEqual(['claude-code', 'codex'])
  expect(second.nodes.spec!.error).toMatch(/^claude-code 处于熔断冷却（额度用完或被限流，预计 .*）；codex 处于熔断冷却/)
  expect(second.nodes.spec!.error).toContain('处理建议：预计')
})

it('自带订阅报错没写时间时，从配额快照里已用尽窗口读恢复时间', async () => {
  const resetsAt = new Date(Date.now() + 3 * 3_600_000).toISOString()
  const f = await fixture(async () => ({ ok: false, finalText: '', error: expired }), async () => ({ ok: false, finalText: '', error: 'HTTP 429 rate_limit' }))
  await writeCachedQuotaSnapshot(f.stores.meshonalDir, { stale: false, refreshing: false, refreshCooldownSec: 60, agents: [{
    harness: 'codex', name: 'Codex', status: 'ok', pools: [{ windows: [
      { id: '5h', label: '5 小时窗口', remainingPct: 0, resetsAt },
      { id: 'weekly', label: '7 天窗口', remainingPct: 40, resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() },
    ] }] }] })
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.nodes.spec!.error).toContain('codex 额度用完或被限流（预计')
  const codex = (await listHarnessHealth(f.stores.meshonalDir)).find((entry) => entry.harness === 'codex')
  expect(codex).toMatchObject({ state: 'open', resetAt: resetsAt, resetSource: 'quota' })
})

it('上下文超长不换 harness，也不记熔断', async () => {
  const f = await fixture(async () => ({ ok: false, finalText: '', error: 'prompt is too long: 210000 tokens > 200000 maximum' }))
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '' })]) })
  expect(state.nodes.spec!.status).toBe('failed')
  expect(f.calls).toEqual(['claude-code'])
  expect(await listHarnessHealth(f.stores.meshonalDir)).toEqual([])
})

const EXITED = 'ACP 进程提前退出（71），请检查 agent 登录和运行环境'
const spec = () => workflow([agent({ id: 'spec', title: '', role: 'pm', prompt: '写 spec' })])

it('Agent 进程退出先在原执行器上重启一次，好了就不切备用', async () => {
  let runs = 0
  const f = await fixture(async () => ++runs === 1 ? { ok: false, finalText: '', error: EXITED } : { ok: true, finalText: '重启后完成' })
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: spec() })
  expect(state.status).toBe('succeeded')
  expect(f.calls).toEqual(['claude-code', 'claude-code'])
  expect(await logsOf(f, state.runId)).toContainEqual(expect.stringMatching(/^claude-code 的进程退出了，重启后再试一次：/))
})

it('重启后还是退出就切备用；没有备用时报出原因和处理建议', async () => {
  const f = await fixture(async () => ({ ok: false, finalText: '', error: EXITED }))
  expect((await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: spec() })).status).toBe('succeeded')
  expect(f.calls).toEqual(['claude-code', 'claude-code', 'codex'])

  const alone = await fixture(async () => ({ ok: false, finalText: '', error: EXITED }))
  alone.deps.profiles.pm!.harness.fallback = []
  const state = await createEngine(alone.deps).start({ requirementId: alone.requirementId, workflow: spec() })
  expect(alone.calls).toEqual(['claude-code', 'claude-code'])
  expect(state.nodes.spec!.error).toMatch(/^claude-code Agent 进程退出：ACP 进程提前退出（71）.*\n处理建议：/s)
})

it('干到一半进程退出，重启后接着原会话，不从头再来', async () => {
  const seen: Array<string | undefined> = []
  const f = await fixture(async () => ({ ok: true, finalText: '' }))
  f.deps.harnesses['claude-code'] = { id: 'claude-code', displayName: 'claude-code', capabilities: { resume: true }, available: async () => ({ ok: true }),
    async run(request, emit) {
      seen.push(request.sessionId)
      emit({ type: 'started', sessionId: 'sess-1' })
      if (seen.length > 1) return { ok: true, sessionId: 'sess-1', finalText: '接着做完' }
      emit({ type: 'message', role: 'assistant', text: '先看代码' })
      return { ok: false, finalText: '', error: EXITED }
    } }
  const state = await createEngine(f.deps).start({ requirementId: f.requirementId, workflow: spec() })
  expect(state.status).toBe('succeeded')
  expect(seen).toEqual([undefined, 'sess-1'])
})

it('远端设备离线不会让本机的同名执行器进冷却；整条链都等设备时按间隔等它回来', async () => {
  const f = await fixture(async () => ({ ok: true, finalText: '本机完成' }))
  f.deps.profiles.pm!.harness = { harness: 'claude-code', target: { locality: 'remote' }, fallback: [] }
  f.stores.config.retry = { transientBackoffMs: [1] }
  let online = false
  const remote: HarnessAdapter = { id: 'remote:claude-code', displayName: '远端', run: async () => ({ ok: true, finalText: '远端完成' }),
    available: async () => online ? { ok: true } : (online = true, { ok: false, reason: '没有在线且支持 claude-code 的远端设备' }) }
  const state = await createEngine({ ...f.deps, resolveRemoteHarness: () => remote }).start({ requirementId: f.requirementId, workflow: spec() })
  expect(state.status).toBe('succeeded')
  expect(await logsOf(f, state.runId)).toContainEqual(expect.stringMatching(/^远端设备不可用，1 秒后重试/))
  expect((await listHarnessHealth(f.stores.meshonalDir)).map((entry) => entry.harness)).toEqual(['remote:claude-code'])
})
