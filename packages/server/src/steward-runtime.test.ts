import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { dispatchQueue, initProject, listDispatchTallies, resetHarnessCircuit, StewardAgent, type HarnessAdapter, type HarnessEvent, type HarnessRequest, type ProviderBridge, type StewardPrefs } from '@meshonal/core'
import { createStewardDeps } from './steward-routes.js'
import { failureText, STEWARD_IDLE_MS, stewardRuntime } from './steward-runtime.js'
import { clearHarnessAvailability } from './harness-availability.js'
import { StewardMcp } from './steward-mcp.js'
import { fail, json } from './http.js'
import { STREAMING } from './routes.js'
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { vi.unstubAllEnvs(); for (const fn of cleanup.splice(0).reverse()) await fn() })
const prefs: StewardPrefs = { trust: 'confirm', digestTimes: [] }
function adapter(id: string, protocols: string[], available = true, customProvider = true): HarnessAdapter {
  return { id, displayName: id, capabilities: { mcp: true, customProvider, providerProtocols: protocols },
    available: async () => ({ ok: available }), run: vi.fn(async () => ({ ok: true, finalText: 'done' })) }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-runtime-')); cleanup.push(() => rm(root, { recursive: true, force: true }))
  const stores = await initProject(root, { name: '商店' })
  stores.config.models = { good: { id: 'g', provider: 'chat' }, missing: { id: 'm', provider: 'key' }, incompatible: { id: 'i', provider: 'other' } }
  stores.config.providers = {
    chat: { protocol: 'openai-chat', baseURL: 'http://example.invalid' },
    key: { protocol: 'openai-chat', baseURL: 'http://example.invalid', apiKeyEnv: 'MESHONAL_M8_TEST_MISSING' },
    other: { protocol: 'unsupported', baseURL: 'http://example.invalid' },
  }
  vi.stubEnv('MESHONAL_M8_TEST_MISSING', '')
  const deps = createStewardDeps({ projectDir: root }, 'alice')
  const open = deps.open
  deps.open = async id => ({ ...await open(id), stores })
  const native = adapter('native', ['openai-chat', 'anthropic-messages'])
  const codex = adapter('codex', ['openai-chat', 'openai-responses'])
  const claude = adapter('claude-code', ['anthropic-messages'], false)
  // other 不接 MCP：管家的工具改走命令行
  const adapters = { native, codex, 'claude-code': claude, other: { ...adapter('other', []), capabilities: { mcp: false, customProvider: true } } }
  const mcp = new StewardMcp()
  const server = createServer((request, response) => {
    void mcp.handle({ request, response, stores, url: new URL(request.url!, 'http://localhost'), params: {} })
      .then(result => { if (result !== STREAMING) json(response, result) }, error => fail(response, error))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/steward/mcp`
  cleanup.push(async () => { mcp.close(); await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }) })
  const runtime = stewardRuntime(deps, 'alice', mcp, () => url, () => adapters)
  const request = (token?: string, method = 'tools/list', params?: unknown, user?: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(user ? { 'x-meshonal-user': user } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return { root, stores, deps, adapters, mcp, runtime, request, url }
}
it('运行组合展示可用、缺密钥、协议不匹配和未安装原因，默认只认默认空间', async () => {
  const f = await fixture()
  f.stores.config.steward = { harness: { harness: 'native', model: 'good' } }
  const choices = await f.runtime.runtimeChoices!(prefs)
  const choice = (harness: string, model: string) => choices.find(c => c.harness === harness && c.model === model)!
  expect(choice('native', 'good')).toMatchObject({ available: true, isDefault: true, harnessLabel: '内置（直连模型 API）' })
  expect(choice('native', 'missing')).toMatchObject({ available: false, reason: expect.stringContaining('缺少密钥环境变量') })
  expect(choice('native', 'incompatible')).toMatchObject({ available: false, reason: expect.stringContaining('协议不匹配') })
  expect(choice('claude-code', 'good').reason).toContain('未安装')
  // 接不了 MCP 的也能选：工具改走命令行
  expect(choices.filter(c => c.harness === 'other')).toMatchObject([{ model: undefined, available: true }, { model: 'good', available: true }, { model: 'missing' }, { model: 'incompatible' }])
  f.adapters['claude-code'] = adapter('claude-code', [], true, false)
  expect((await f.runtime.runtimeChoices!(prefs)).filter(c => c.harness === 'claude-code')).toMatchObject([{ model: undefined, available: true }])
  const preferred = await f.runtime.runtimeChoices!({ ...prefs, harness: { harness: 'codex', model: 'good' } })
  expect(preferred.filter(c => c.isDefault)).toMatchObject([{ harness: 'codex', model: 'good' }])
  const other = { ...f.stores, projectDir: join(f.root, 'other'), config: { ...f.stores.config, models: { good: { id: 'preferred-model', provider: 'chat' } } } }
  const visible = await f.deps.spaces(), open = f.deps.open
  f.deps.spaces = async () => [...visible, { ...visible[0]!, id: 'preferred' }]
  f.deps.open = async id => id === 'preferred' ? { ...await open(visible[0]!.id), stores: other } : open(id)
  const selected = await f.runtime.runtimeChoices!({ ...prefs, defaultSpace: 'preferred' })
  expect(selected.filter(c => c.harness === 'native')).toMatchObject([{ model: 'good', modelLabel: 'preferred-model', spaceId: 'preferred' }])
})
it('没点名时按派活规则选：主选没装就用备用并在回复里说明，结果记进健康和成绩；点名的不换', async () => {
  const f = await fixture()
  f.stores.config.steward = { harness: { harness: 'claude-code' } }
  f.stores.config.scheduling = { harness: { harness: 'codex' } }
  const ask = async (runtime: Awaited<ReturnType<NonNullable<typeof f.runtime.resolveRuntime>>>) =>
    runtime.run!({ threadId: 'thread-a', messages: [{ role: 'user', content: '你好' }], specs: [], call: async () => ({}), onEvent: () => {}, signal: new AbortController().signal })
  const first = await f.runtime.resolveRuntime!(prefs)
  expect(first.harness).toBe('codex')
  expect(await ask(first)).toBe('done\n\n（没用主选 claude-code：claude-code 未安装或不可用，请安装后重新选择；这一轮由 codex 回答。）')
  expect(await listDispatchTallies(f.stores.meshonalDir)).toMatchObject([{ role: 'steward', harness: 'codex', ok: 1, total: 1 }])
  // 主选装好了但登录过期：还没开口就失败，当场换备用；下一轮先避开它
  f.adapters['claude-code'] = { ...adapter('claude-code', ['anthropic-messages']), run: async () => ({ ok: false, finalText: '', error: '401 Unauthorized' }) }
  clearHarnessAvailability(f.stores.projectDir)
  const second = await f.runtime.resolveRuntime!(prefs)
  expect(second.harness).toBe('claude-code')
  expect(await ask(second)).toBe('done\n\n（没用主选 claude-code：登录或认证失败；这一轮由 codex 回答。）')
  expect(second.harness).toBe('codex')
  expect(await ask(await f.runtime.resolveRuntime!(prefs))).toContain('没用主选 claude-code：冷却中（登录或认证失败')
  await expect(ask(await f.runtime.resolveRuntime!(prefs, { harness: 'claude-code' }))).rejects.toThrow('claude-code 回复失败')
  expect(dispatchQueue(f.stores.meshonalDir).view().space.active).toBe(0)
})
it('已经说了话、动了手，或失败和账号环境无关：如实报错，不换一个重说一遍', async () => {
  const f = await fixture()
  f.stores.config.steward = { harness: { harness: 'claude-code' } }
  f.stores.config.scheduling = { harness: { harness: 'codex' } }
  const fail = async (event: HarnessEvent | undefined, error: string) => {
    await resetHarnessCircuit(f.stores.meshonalDir)
    f.adapters['claude-code'] = { ...adapter('claude-code', ['anthropic-messages']), run: async (_, emit) => { if (event) emit(event); return { ok: false, finalText: '', error } } }
    clearHarnessAvailability(f.stores.projectDir)
    const runtime = await f.runtime.resolveRuntime!(prefs)
    await expect(runtime.run!({ threadId: 'thread-a', messages: [{ role: 'user', content: '你好' }], specs: [], call: async () => ({}), onEvent: () => {}, signal: new AbortController().signal }))
      .rejects.toThrow('claude-code 回复失败')
  }
  await fail({ type: 'message', role: 'assistant', text: '我先看一下' }, '401 Unauthorized')
  await fail({ type: 'tool_call', tool: 'exec', input: 'ls', output: '', ok: true }, '401 Unauthorized')
  await fail(undefined, '输出格式不对')
})
it('离线和直连对话不探测未选中的 CLI', async () => {
  const f = await fixture()
  const probe = vi.fn(async () => ({ ok: true }))
  const adapters = { ...f.adapters, unrelated: { ...adapter('unrelated', []), available: probe } }
  const runtime = stewardRuntime(f.deps, 'alice', f.mcp, () => f.url, () => adapters)
  await expect(runtime.resolveRuntime!(prefs)).resolves.toEqual({})
  await expect(runtime.resolveRuntime!(prefs, { harness: 'native', model: 'good' }))
    .resolves.toMatchObject({ chat: expect.any(Function), model: 'good' })
  expect(probe).not.toHaveBeenCalled()
  await runtime.runtimeChoices!(prefs)
  expect(probe).toHaveBeenCalledOnce()
})
it('没设默认空间时取第一个配了模型的空间；设了就只认它', async () => {
  const f = await fixture()
  const visible = await f.deps.spaces(), open = f.deps.open
  const empty = { ...f.stores, projectDir: join(f.root, 'empty'), config: { ...f.stores.config, models: {}, providers: {} } }
  f.deps.spaces = async () => [{ ...visible[0]!, id: 'empty' }, ...visible]
  f.deps.open = async id => id === 'empty' ? { ...await open(visible[0]!.id), stores: empty } : open(id)
  expect((await f.runtime.runtimeChoices!(prefs)).find(c => c.harness === 'native' && c.model === 'good')).toMatchObject({ available: true, spaceId: visible[0]!.id })
  expect((await f.runtime.runtimeChoices!({ ...prefs, defaultSpace: 'empty' })).some(c => c.harness === 'native')).toBe(false)
})
it('匹配备用 provider 协议，runtime 校验与 native 会话选择优先于偏好', async () => {
  const f = await fixture()
  f.stores.config.providers!.chat!.endpoints = { 'anthropic-messages': 'http://example.invalid/anthropic' }
  f.adapters['claude-code'] = adapter('claude-code', ['anthropic-messages'])
  const choices = await f.runtime.runtimeChoices!(prefs)
  expect(choices.find(c => c.harness === 'claude-code' && c.model === 'good')?.available).toBe(true)
  // 能换 provider 的 harness 也列出"自带模型"，排在空间模型前面
  expect(choices.filter(c => c.harness === 'claude-code')[0]).toMatchObject({ model: undefined, modelLabel: expect.stringContaining('自带模型'), available: true })
  await expect(f.runtime.resolveRuntime!(prefs, { harness: 'native', model: 'missing' })).rejects.toMatchObject({ status: 400 })
  await expect(f.runtime.resolveRuntime!(prefs, { harness: 'unknown' })).rejects.toMatchObject({ status: 400 })
  const native = await f.runtime.resolveRuntime!({ ...prefs, harness: { harness: 'codex', model: 'good' } }, { model: 'good' })
  expect(native.chat).toBeTypeOf('function'); expect(native.model).toBe('good'); expect(native.run).toBeUndefined()
})
it('协议对不上的外部 harness 经协议桥：列为可用并标出桥接，每轮开一条路由、结束就关', async () => {
  const f = await fixture()
  f.adapters.codex = adapter('codex', ['openai-responses'])
  const direct = await f.runtime.runtimeChoices!(prefs)
  expect(direct.find(c => c.harness === 'codex' && c.model === 'good')).toMatchObject({ available: false, reason: expect.stringContaining('协议不匹配') })
  const close = vi.fn(async () => {})
  const open = vi.fn<ProviderBridge['open']>(async (target, accept) => ({ provider: { id: target.id, protocol: accept, baseURL: 'http://127.0.0.1:1/bridge', apiKeyEnv: 'MESHONAL_BRIDGE_TOKEN' }, env: { MESHONAL_BRIDGE_TOKEN: 'one-time' }, close }))
  const bridge: ProviderBridge = { supports: (accept, upstream) => accept === 'openai-responses' && upstream === 'openai-chat', open, close: async () => {} }
  const runtime = stewardRuntime(f.deps, 'alice', f.mcp, () => f.url, () => f.adapters, bridge)
  const choices = await runtime.runtimeChoices!(prefs)
  expect(choices.find(c => c.harness === 'codex' && c.model === 'good')).toMatchObject({ available: true, pairing: { mode: 'bridge', protocol: 'openai-responses', upstream: 'openai-chat' } })
  expect(choices.find(c => c.harness === 'codex' && c.model === undefined)).toMatchObject({ available: true, pairing: { mode: 'builtin' } })
  expect(choices.find(c => c.harness === 'native' && c.model === 'good')?.pairing).toBeUndefined()
  const { run } = await runtime.resolveRuntime!(prefs, { harness: 'codex', model: 'good' })
  await run!({ threadId: 'thread-a', messages: [{ role: 'user', content: '你好' }], specs: [], call: async () => ({}), onEvent: () => {} })
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat', protocol: 'openai-chat' }), 'openai-responses', { model: 'g' })
  expect(vi.mocked(f.adapters.codex.run).mock.calls[0]![0]).toMatchObject({ model: 'g', provider: { protocol: 'openai-responses', baseURL: 'http://127.0.0.1:1/bridge' }, env: { MESHONAL_BRIDGE_TOKEN: 'one-time' } })
  expect(close).toHaveBeenCalledOnce()
})
it('MCP initialize/list/call 往返、用户与会话绑定、过期与非本机拒绝', async () => {
  const f = await fixture(), call = vi.fn(async () => ({ done: true }))
  const grant = f.mcp.issue({ userId: 'alice', threadId: 'thread-a', specs: [{ name: 'query', description: '查询', parameters: { type: 'object' } }], call })
  expect((await f.request()).status).toBe(401)
  expect((await f.request(grant.token, 'tools/list', undefined, 'bob')).status).toBe(403)
  expect(await (await f.request(grant.token, 'initialize')).json()).toMatchObject({ result: { capabilities: { tools: {} } } })
  expect((await f.request(grant.token, 'notifications/initialized')).status).toBe(202)
  expect(await (await f.request(grant.token)).json()).toMatchObject({ result: { tools: [{ name: 'query', inputSchema: { type: 'object' } }] } })
  expect(await (await f.request(grant.token, 'tools/call', { name: 'query', threadId: 'other' })).json()).toMatchObject({ error: { code: -32602 } })
  expect(call).not.toHaveBeenCalled()
  expect(await (await f.request(grant.token, 'tools/call', { name: 'query', arguments: { x: 1 } })).json()).toMatchObject({ result: { content: [{ type: 'text', text: '{"done":true}' }] } })
  expect(call).toHaveBeenCalledWith('query', { x: 1 })
  await expect(f.mcp.handle({ request: { socket: { remoteAddress: '10.0.0.1' } } } as Parameters<typeof f.mcp.handle>[0])).rejects.toMatchObject({ status: 403 })
  grant.revoke(); expect((await f.request(grant.token)).status).toBe(401)
})
it.each([false, true])('mock harness 经真实 MCP 工具产生实体和提案，映射事件且结束即撤销令牌（失败=%s）', async failure => {
  const f = await fixture()
  let captured!: HarnessRequest
  f.adapters.codex.run = vi.fn(async (request, emit) => {
    captured = request
    const token = request.mcpServers![0]!.headers!.Authorization!.slice(7)
    const list = await (await f.request(token)).json()
    expect(list.result.tools.some((t: { name: string }) => t.name === 'show')).toBe(true)
    const space = (await f.deps.spaces())[0]!
    const shown = await (await f.request(token, 'tools/call', { name: 'show', arguments: { blocks: [{ type: 'entity', view: 'attention', ref: { type: 'space', id: space.id, spaceId: space.id } }] } })).json()
    expect(shown.result.isError).toBeUndefined()
    const proposed = await (await f.request(token, 'tools/call', { name: 'propose', arguments: { title: '记忆', summary: '用户要求', steps: [{ kind: 'file', path: 'profile.md', content: 'mock memory' }] } })).json()
    expect(proposed.result.isError).toBeUndefined()
    emit({ type: 'message', role: 'assistant', text: '已经查看' })
    emit({ type: 'tool_call', tool: 'mcp__meshonal__list_spaces', input: '{}', ok: true })
    return failure ? { ok: false, finalText: '', error: 'mock harness failure' } : { ok: true, finalText: '已经查看' }
  })
  Object.assign(f.deps, f.runtime)
  const agent = new StewardAgent(f.deps, 'alice')
  try {
    await agent.ready
    await agent.store.write('prefs.json', { ...prefs, harness: { harness: 'codex', model: 'good' } })
    const message = await agent.ask({ text: '帮我看看' })
    expect(message.status).toBe(failure ? 'error' : 'done')
    expect(message.proposalIds).toHaveLength(1)
    expect(message.blocks).toMatchObject([{ type: 'entity', view: 'attention' }])
    expect(captured).toMatchObject({ cwd: f.root, readOnly: true, model: 'g', mcpServers: [{ name: 'meshonal', url: f.url }], systemAppend: expect.any(String), prompt: expect.stringContaining('帮我看看') })
    expect(f.adapters.codex.run).toHaveBeenCalledOnce()
    expect((await f.request(captured.mcpServers![0]!.headers!.Authorization!.slice(7))).status).toBe(401)
    // 经 MCP 真调用的工具记一次；harness 事件里的 meshonal 工具不再重复记
    if (!failure) {
      expect(message.tools).toContainEqual(expect.objectContaining({ tool: 'show', ok: true }))
      expect(message.tools!.filter((t) => t.tool === 'show')).toHaveLength(1)
      expect(message.tools).not.toContainEqual(expect.objectContaining({ tool: 'list_spaces' }))
    }
    else expect(await agent.store.thread(message.threadId)).toMatchObject({ status: 'error', error: expect.stringContaining('请检查配置后重试') })
  } finally { agent.close() }
})

it('接不了 MCP 的 harness：工具改走本轮有效的命令行，用法进系统提示，shell 那一步不重复记卡', async () => {
  const f = await fixture()
  let captured!: HarnessRequest, command!: string
  const run = promisify(execFile)
  f.adapters.other.run = vi.fn(async (request, emit) => {
    captured = request
    command = /`(\S+) list`/.exec(request.systemAppend!)![1]!
    expect((await run(command, ['list'])).stdout).toContain('## show')
    const space = (await f.deps.spaces())[0]!
    const args = JSON.stringify({ blocks: [{ type: 'entity', view: 'attention', ref: { type: 'space', id: space.id, spaceId: space.id } }] })
    const shell = { type: 'tool_call' as const, tool: 'exec', input: JSON.stringify({ command: `${command} call show '${args}'` }), ok: true }
    emit(shell)
    await run(command, ['call', 'show', args])
    // 参数从 stdin 传；工具名错了以非零退出并把原因写到 stderr
    const piped = run(command, ['call', 'show'])
    piped.child.stdin!.end(args)
    await piped
    await expect(run(command, ['call', 'nope', '{}'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('工具不存在') })
    emit({ ...shell, input: JSON.stringify({ command: 'ls' }) })
    emit({ type: 'message', role: 'assistant', text: '已经查看' })
    return { ok: true, finalText: '已经查看' }
  })
  const agent = new StewardAgent({ ...f.deps, ...f.runtime }, 'alice')
  try {
    const posted = await agent.post({ text: '帮我看看', runtime: { harness: 'other' } })
    const message = await posted.done
    expect(message.status).toBe('done')
    expect(captured.mcpServers).toBeUndefined()
    expect(captured.systemAppend).toContain('## Meshonal 工具（命令行）')
    expect(captured.systemAppend).toMatch(/- show：/)
    expect(message.tools!.filter(t => t.tool === 'show')).toHaveLength(2)
    expect(message.tools).toContainEqual(expect.objectContaining({ tool: 'exec', input: { command: 'ls' } }))
    expect(message.tools!.some(t => JSON.stringify(t.input).includes(command))).toBe(false)
    // 这一轮结束：命令连同中继一起收掉
    expect(existsSync(command)).toBe(false)
  } finally { await agent.drain(); agent.close() }
})

it('新会话第一轮直接使用请求指定的 mock harness，覆盖默认选择', async () => {
  const f = await fixture()
  const agent = new StewardAgent({ ...f.deps, ...f.runtime }, 'alice')
  try {
    const posted = await agent.post({ text: '第一轮', runtime: { harness: 'codex', model: 'good' } })
    expect(posted.thread.runtime).toEqual({ harness: 'codex', model: 'good' })
    expect((await posted.done).status).toBe('done')
    expect(f.adapters.codex.run).toHaveBeenCalledOnce()
    expect(f.adapters.native.run).not.toHaveBeenCalled()
    expect(vi.mocked(f.adapters.codex.run).mock.calls[0]![0].model).toBe('g')
  } finally { await agent.drain(); agent.close() }
})

it('管家透传显式 provider、原始模型 ID 和 effort，别名仍沿用 HarnessSelector 语义', async () => {
  const f = await fixture()
  for (const selection of [
    { harness: 'codex', provider: 'chat', model: 'vendor/raw', effort: 'high' as const },
    { harness: 'codex', provider: 'chat', model: 'good', effort: 'max' as const },
  ]) {
    const runtime = await f.runtime.resolveRuntime!(prefs, selection)
    await runtime.run!({ threadId: 't', messages: [{ role: 'user', content: 'OK' }], specs: [], call: async () => '', onEvent: () => {} })
    expect(f.adapters.codex.run).toHaveBeenLastCalledWith(expect.objectContaining({
      model: selection.model === 'good' ? f.stores.config.models!.good!.id : 'vendor/raw',
      effort: selection.effort, provider: expect.objectContaining({ id: 'chat' }),
    }), expect.any(Function))
  }
  await expect(f.runtime.resolveRuntime!(prefs, { harness: 'codex', provider: 'missing-provider', model: 'raw' })).rejects.toMatchObject({ status: 400 })
})

it('原始 native 模型与自带模型可解析，账号未就绪仅拒绝自带', async () => {
  const f = await fixture()
  expect((await f.runtime.resolveRuntime!(prefs, { provider: 'chat', model: 'raw' })).chat).toBeTypeOf('function')
  f.adapters.codex.available = async () => ({ ok: true, ownReady: false, ownReason: '请登录' })
  clearHarnessAvailability(f.stores.projectDir)
  await expect(f.runtime.resolveRuntime!(prefs, { harness: 'codex', model: 'own-raw' })).rejects.toMatchObject({ status: 400, message: '请登录' })
  expect((await f.runtime.resolveRuntime!(prefs, { harness: 'codex', provider: 'chat', model: 'raw' })).run).toBeTypeOf('function')
  const choices = await f.runtime.runtimeChoices!(prefs)
  expect(choices.find(c => c.harness === 'codex' && !c.model)).toMatchObject({ available: false, reason: '请登录' })
  expect(choices.find(c => c.harness === 'codex' && c.model === 'good')?.available).toBe(true)
})

it('CLI 报错给人看：超时说清楚和怎么办，其余去掉日志行和进程信号', () => {
  expect(failureText('TRAE CLI', 'Incomplete Codex stream: missing terminal turn.completed event\nProcess timeout after 600000ms\nProcess terminated by SIGTERM'))
    .toBe('TRAE CLI 30 分钟内没有写完回复，已停止。可以调低推理强度、换个更快的模型，或把问题问得具体一些再试')
  expect(failureText('Codex', '2026-11-10T15:38:24.574545Z ERROR codex_memories_write::phase2: Phase 2 no changes\nunexpected status 401 Unauthorized\nProcess exited with code 1'))
    .toBe('Codex 回复失败：unexpected status 401 Unauthorized；请检查配置后重试')
  expect(failureText('TRAE CLI', '{"type":"error","message":"stream disconnected before completion: We\'re sorry, the request queue size is exceed. Please wait and try again later."}'))
    .toBe('TRAE CLI 的上游模型现在太忙（排队已满或被限流），这一轮没写完。等一会儿点「重试」，或换一个模型')
})

it('回复已写出、进程超时没退出：交回写好的内容并注明可能不完整，不判失败', async () => {
  const f = await fixture()
  f.adapters.codex.run = vi.fn(async (_request, emit) => {
    emit({ type: 'message', role: 'assistant', text: '游戏在 games/tank/index.html' })
    return { ok: false, finalText: '游戏在 games/tank/index.html', error: 'Process timeout after 600000ms\nProcess terminated by SIGTERM' }
  })
  const agent = new StewardAgent({ ...f.deps, ...f.runtime }, 'alice')
  try {
    const posted = await agent.post({ text: '成品呢', runtime: { harness: 'codex', model: 'good' } })
    const done = await posted.done
    expect(done.status).toBe('done')
    expect(done.text).toContain('游戏在 games/tank/index.html')
    expect(done.text).toContain('可能不完整')
  } finally { agent.close() }
})

it('还在出事件就一直等；连续 5 分钟没动静才停，并说明是卡住了', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = await fixture()
  let signal: AbortSignal | undefined
  f.adapters.codex.run = vi.fn(async (request, emit) => {
    signal = request.signal
    // 每 4 分钟一个事件，一共 20 分钟：不该被掐
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(STEWARD_IDLE_MS - 60_000)
      emit({ type: 'message', role: 'assistant', text: `第 ${i} 步` })
    }
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(STEWARD_IDLE_MS)
    expect(signal?.aborted).toBe(true)
    return { ok: false, finalText: '', error: 'Process cancelled' }
  })
  const agent = new StewardAgent({ ...f.deps, ...f.runtime }, 'alice')
  try {
    const posted = await agent.post({ text: '慢慢做', runtime: { harness: 'codex', model: 'good' } })
    const done = await posted.done
    expect(done.status).toBe('error')
    expect(done.error).toBe('codex 连续 5 分钟没有任何输出，像是卡住了，已停止。等一会儿点「重试」，或换一个模型')
  } finally { agent.close(); vi.useRealTimers() }
})
