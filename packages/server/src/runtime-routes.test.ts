import { createServer as httpServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { dispatchQueue, initProject, recordDispatch, recordHarnessFailure, resolveSecret, type SchedulingView, type AgentProfile, type RuntimeConfig, type HarnessAdapter, type MeshonalConfig } from '@meshonal/core'
import { createServer, type ServerOptions } from './index.js'
import { configuredChat } from './knowledge-runtime.js'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs() })
async function fixture(extra: Partial<ServerOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-runtime-http-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  vi.stubEnv('MESHONAL_SECRETS_FILE', join(dir, 'secrets/secrets.json'))
  vi.stubEnv('RUNTIME_TEST_KEY', '')
  const stores = await initProject(join(dir, 'space'))
  const config: MeshonalConfig = { ...stores.config, members: [{ id: 'alice', name: 'Alice', role: 'owner' }, { id: 'bob', name: 'Bob', role: 'member' }] }
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify(config))
  const server = await createServer({ projectDir: stores.projectDir, port: 0, ...extra })
  cleanups.push(() => server.close())
  const request = (path: string, method = 'GET', body?: unknown, user = 'alice') => fetch(server.url + path, { method,
    headers: { 'content-type': 'application/json', 'x-meshonal-user': user }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const view = async () => (await request('/api/space/runtime')).json() as Promise<RuntimeConfig>
  const patch = async (input: object) => request('/api/space/runtime', 'PATCH', { baseRevision: (await view()).revision, reason: '  保留原因  ', ...input })
  return { stores, config, request, view, patch }
}
async function fakeProvider() {
  const calls: Array<{ method: string; path: string; authorization?: string; payload: unknown }> = []
  const server = httpServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString()
    calls.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization, payload: raw ? JSON.parse(raw) : undefined })
    res.setHeader('content-type', 'application/json')
    if (req.url?.includes('denied')) { res.writeHead(401); res.end(JSON.stringify({ error: req.headers.authorization })); return }
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: 'test' }] } : {
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 },
    }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  return { calls, baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` }
}

it('读视图预设、owner 权限、400 字段错误、409 与空密钥体约定', async () => {
  const f = await fixture()
  const initial = await f.view()
  expect(initial.presets.providers.map(p => p.displayName)).toEqual(['OpenAI', 'Anthropic', 'DeepSeek', 'Moonshot', '智谱', '阿里百炼', '火山方舟', 'MiniMax 国际', 'MiniMax 国内', '方舟 Coding Plan', '硅基流动', 'OpenRouter', 'Azure OpenAI', 'Ollama', 'vLLM', 'LM Studio', 'LiteLLM'])
  expect(initial.presets.acp.length).toBeGreaterThanOrEqual(8)
  expect((await f.request('/api/space/runtime', 'PATCH', { baseRevision: initial.revision, reason: 'try', roles: {} }, 'bob')).status).toBe(403)
  expect((await f.request('/api/secrets/RUNTIME_TEST_KEY', 'PUT', { value: 'synthetic' }, 'bob')).status).toBe(403)
  expect((await f.request('/api/secrets/lowercase', 'PUT', { value: 'synthetic' })).status).toBe(400)
  expect((await f.request('/api/secrets/RUNTIME_TEST_KEY', 'PUT', { value: '', reason: '空值校验' })).status).toBe(400)
  const invalid = await f.patch({ models: { wrong: { provider: 'missing', id: 'x' } } })
  expect(invalid.status).toBe(400); expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('models.wrong.provider') })
  const saved = await f.patch({ roles: { dev: { harness: 'mock' } } }); expect(saved.status).toBe(200)
  expect((await f.request('/api/space/runtime', 'PATCH', { baseRevision: initial.revision, reason: 'stale', roles: {} })).status).toBe(409)
})

it('调度：owner 能改默认执行器和上限；此刻的名额、冷却中的执行器和成绩读得到', async () => {
  const f = await fixture()
  expect((await f.patch({ scheduling: { harness: { harness: 'codex' }, limits: { space: 3, harness: { codex: 2 } } } })).status).toBe(200)
  expect((await f.view()).scheduling).toMatchObject({ harness: { harness: 'codex' }, limits: { space: 3, harness: { codex: 2 } } })
  expect((await f.patch({ scheduling: { limits: { space: 0 } } })).status).toBe(400)
  await recordHarnessFailure(f.stores.meshonalDir, { harness: 'claude-code' }, '登录或认证失败', '401')
  await recordDispatch(f.stores.meshonalDir, { role: 'dev', harness: 'codex' }, true)
  let finish!: () => void
  const chat = dispatchQueue(f.stores.meshonalDir).interactive({ title: '总管对话', role: 'steward' }, 'codex', () => new Promise<void>(resolve => { finish = resolve }))
  const view = await (await f.request('/api/space/scheduling', 'GET', undefined, 'bob')).json() as SchedulingView
  finish(); await chat
  expect(view.space).toEqual({ active: 1, limit: 3 })
  expect(view.active).toEqual([{ title: '总管对话', role: 'steward', harness: 'codex', since: expect.any(String) }])
  expect(view.harnesses).toEqual([{ harness: 'claude-code', active: 0, cooling: { kind: '登录或认证失败', until: expect.any(String) } }, { harness: 'codex', active: 1, limit: 2 }])
  expect(view.records).toEqual([{ role: 'dev', harness: 'codex', ok: 1, total: 1 }])
})

it('已有同名 Antigravity 配置可继续编辑，移除时角色可改用自动注册项', async () => {
  const f = await fixture()
  const custom = { id: 'antigravity', kind: 'acp', command: ['/custom/sidecar'], permissions: 'reject' } as const
  await writeFile(join(f.stores.projectDir, 'meshonal.config.json'), JSON.stringify({ ...f.config, harnesses: [custom] }))
  expect((await f.patch({ roles: { dev: { harness: 'antigravity' } } })).status).toBe(200)
  expect((await f.view()).harnesses).toContainEqual(custom)
  expect((await f.patch({ harnesses: { antigravity: null } })).status).toBe(200)
  expect((await f.view()).roles.dev?.harness).toBe('antigravity')
})

it('本机密钥不回传；列模型零计费、model 门禁与一次请求；管家消费同一解析函数', async () => {
  const f = await fixture()
  const provider = await fakeProvider()
  const secret = 'synthetic-http-local-credential'
  const put = await f.request('/api/secrets/RUNTIME_TEST_KEY', 'PUT', { value: secret, reason: '  配置测试密钥  ' })
  expect(put.status).toBe(200)
  expect(await put.json()).toEqual({ name: 'RUNTIME_TEST_KEY', source: 'local' })
  expect(process.env.RUNTIME_TEST_KEY).toBe('')
  expect((await f.patch({ providers: { test: { protocol: 'openai-chat', baseURL: provider.baseURL, apiKeyEnv: 'RUNTIME_TEST_KEY' } }, models: { small: { provider: 'test', id: 'test' } } })).status).toBe(200)
  const view = await f.view()
  expect(view.keys).toEqual({ RUNTIME_TEST_KEY: 'local' })
  expect(JSON.stringify(view)).not.toContain(secret)
  const probe = await f.request('/api/space/runtime/test', 'POST', { target: { kind: 'provider', id: 'test' } })
  expect(await probe.json()).toMatchObject({ ok: true, billed: false, detail: '返回 1 个模型' })
  expect(provider.calls).toHaveLength(1)
  expect(provider.calls[0]).toMatchObject({ method: 'GET', path: '/v1/models', authorization: `Bearer ${secret}` })
  for (const allowBilled of [undefined, false, 'true', 1]) {
    expect((await f.request('/api/space/runtime/test', 'POST', { target: { kind: 'model', alias: 'small' }, allowBilled })).status).toBe(400)
  }
  expect(provider.calls).toHaveLength(1)
  expect(await (await f.request('/api/space/runtime/test', 'POST', { target: { kind: 'model', alias: 'small' }, allowBilled: true })).json()).toMatchObject({ ok: true, billed: true })
  expect(provider.calls).toHaveLength(2)
  expect(provider.calls[1]).toMatchObject({ method: 'POST', payload: { max_tokens: 1, model: 'test' } })
  const runtimeStores = { ...f.stores, config: { ...f.config, providers: view.providers, models: view.models } }
  const chat = configuredChat(runtimeStores, 'small')
  expect(chat.info.configured).toBe(true)
  expect((await chat.chat!({ model: '', messages: [] })).message.content).toBe('ok')
  expect((await readFile(join(f.stores.projectDir, '.meshonal/space-events.jsonl'), 'utf8'))).not.toContain(secret)
  expect(await (await f.request('/api/secrets/RUNTIME_TEST_KEY', 'DELETE', { reason: '  删除测试密钥  ' })).json()).toEqual({ name: 'RUNTIME_TEST_KEY', source: 'missing' })
  expect(resolveSecret('RUNTIME_TEST_KEY')).toBeUndefined()
})

it('失败响应不回显远端正文；计费请求失败也如实标记 billed', async () => {
  const f = await fixture(); const provider = await fakeProvider()
  await f.request('/api/secrets/RUNTIME_TEST_KEY', 'PUT', { value: 'synthetic-failure-secret', reason: '失败脱敏测试' })
  await f.patch({ providers: { test: { protocol: 'openai-chat', baseURL: provider.baseURL + '/denied', apiKeyEnv: 'RUNTIME_TEST_KEY' } }, models: { small: { provider: 'test', id: 'test' } } })
  const response = await f.request('/api/space/runtime/test', 'POST', { target: { kind: 'model', alias: 'small' }, allowBilled: true })
  expect(await response.json()).toMatchObject({ ok: false, billed: true, message: expect.stringContaining('HTTP 401') })
  expect(provider.calls).toHaveLength(1)
})

it('harness 传回 detail 并脱敏；停用项不进行探测', async () => {
  const available = vi.fn(async () => ({ ok: true, detail: 'agent v1 protocol 1 synthetic-detail-secret' }))
  const harness: HarnessAdapter = { id: 'codex', displayName: 'fake', available, run: async () => ({ ok: true, finalText: '' }) }
  const f = await fixture({ resolveRuntime: async stores => ({ stores, harnesses: { codex: harness }, profiles: {}, knowledge: [] }) })
  await f.request('/api/secrets/DETAIL_KEY', 'PUT', { value: 'synthetic-detail-secret', reason: '探测脱敏测试' })
  expect(await (await f.request('/api/space/runtime/test', 'POST', { target: { kind: 'harness', id: 'codex' } })).json()).toMatchObject({ ok: true, billed: false, detail: 'agent v1 protocol 1 [REDACTED]' })
  await f.patch({ harnessOverrides: { codex: { disabled: true } } })
  expect(await (await f.request('/api/space/runtime/test', 'POST', { target: { kind: 'harness', id: 'codex' } })).json()).toMatchObject({ ok: false, billed: false, message: '本空间已停用' })
  expect(available).toHaveBeenCalledTimes(1)
})

it('角色档案（含备用）还在用的 harness 不能删或停用；早已失效的引用不挡别的修改', async () => {
  const fake = (id: string): HarnessAdapter => ({ id, displayName: id, available: async () => ({ ok: true }), run: async () => ({ ok: true, finalText: '' }) })
  const profile = (role: string, harness: AgentProfile['harness']): AgentProfile => ({ role, title: role, description: '', instructions: '', skills: [], writeScope: [], harness })
  const f = await fixture({ resolveRuntime: async stores => ({ stores, knowledge: [],
    harnesses: Object.fromEntries(['codex', 'mock', ...(stores.config.harnesses ?? []).map(h => h.id)].filter(id => !stores.config.harnessOverrides?.[id]?.disabled).map(id => [id, fake(id)])),
    profiles: {
      auditor: profile('auditor', { harness: 'mock', fallback: [{ harness: 'extra' }] }),
      dev: profile('dev', { harness: 'codex' }),
      stale: profile('stale', { harness: 'mock', fallback: [{ harness: 'ghost' }] }),
    } }) })
  expect((await f.patch({ harnesses: { extra: { id: 'extra', kind: 'cli', command: ['synthetic-cli'], output: { format: 'text' } } } })).status).toBe(200)
  const removed = await f.patch({ harnesses: { extra: null } })
  expect(removed.status).toBe(400)
  expect((await removed.json()).error).toBe('harness extra 仍被角色使用：auditor（备用）。先在角色设置里换掉再删除或停用')
  const disabled = await f.patch({ harnessOverrides: { codex: { disabled: true } } })
  expect(disabled.status).toBe(400)
  expect((await disabled.json()).error).toContain('harness codex 仍被角色使用：dev。')
  expect((await f.view()).harnesses.map(h => h.id)).toEqual(['extra'])
  // stale 的 ghost 早就不在了，不是这次改动造成的
  expect((await f.patch({ roles: { pm: { harness: 'mock' } } })).status).toBe(200)
})

it('prepare 在落盘前运行，激活在落盘后；遮盖配置可原样往返且审计只记键名', async () => {
  let activated = false
  const prepareRuntime = vi.fn<NonNullable<ServerOptions['prepareRuntime']>>(async (stores, next) => {
    expect(JSON.parse(await readFile(join(stores.projectDir, 'meshonal.config.json'), 'utf8')).harnessOverrides).toBeUndefined()
    expect(next.harnessOverrides?.codex?.command).toBe('/synthetic/new-codex')
    return () => { activated = true }
  })
  const f = await fixture({ prepareRuntime })
  const response = await f.patch({ harnessOverrides: { codex: { command: '/synthetic/new-codex', env: { NORMAL: 'normal-value' } } } })
  expect(response.status).toBe(200); expect(activated).toBe(true)
  expect((await response.json()).harnessOverrides.codex.env.NORMAL).toBe('[REDACTED]')
  const audit = await readFile(join(f.stores.projectDir, '.meshonal/space-events.jsonl'), 'utf8')
  expect(audit).toContain('harnessOverrides.codex'); expect(audit).not.toContain('/synthetic/new-codex'); expect(audit).not.toContain('normal-value')
})

it.each(['PUT', 'DELETE'])('密钥 %s 要求非空 reason，拒绝时不写密钥与审计', async method => {
  const f = await fixture()
  for (const reason of [undefined, '', '  ', 12, null]) {
    const response = await f.request('/api/secrets/RUNTIME_TEST_KEY', method, { value: 'synthetic-rejected', reason })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('reason') })
  }
  const empty = await f.request('/api/secrets/RUNTIME_TEST_KEY', method)
  expect(empty.status).toBe(400)
  expect(await empty.json()).toMatchObject({ error: expect.stringContaining('reason') })
  expect(resolveSecret('RUNTIME_TEST_KEY')).toBeUndefined()
  await expect(readFile(join(f.stores.meshonalDir, 'space-events.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('密钥 PUT/DELETE 的空间审计保留 reason、操作者、密钥名与操作，不含密钥值', async () => {
  const f = await fixture()
  const secret = 'synthetic-audited-secret'
  for (const method of ['PUT', 'DELETE']) {
    const response = await f.request('/api/secrets/RUNTIME_TEST_KEY', method, { ...(method === 'PUT' ? { value: secret } : {}), reason: `  ${method} 原因  ` })
    expect(response.status).toBe(200)
    expect(JSON.stringify(await response.json())).not.toContain(secret)
  }
  const raw = await readFile(join(f.stores.meshonalDir, 'space-events.jsonl'), 'utf8')
  expect(raw).not.toContain(secret)
  const records = raw.trim().split('\n').map(line => JSON.parse(line))
  expect(records).toHaveLength(2)
  for (const [index, operation] of ['PUT', 'DELETE'].entries()) {
    expect(records[index].actor).toEqual({ type: 'human', id: 'alice' })
    const data = JSON.parse(records[index].data.message)
    expect(data.reason).toBe(`  ${operation} 原因  `)
    expect(JSON.parse(data.message)).toEqual({ name: 'RUNTIME_TEST_KEY', operation })
  }
})

it('搭配矩阵与最小任务路由：embedding 排除、停用原因、计费门禁、只读和实际 pairing 摘要', async () => {
  const { createProviderBridge } = await import('@meshonal/harness')
  const bridge = createProviderBridge(); cleanups.push(() => bridge.close())
  const run = vi.fn(async (req: import('@meshonal/core').HarnessRequest) => {
    expect(req.prompt).toBe('只回复 OK'); expect(req.readOnly).toBe(true)
    expect(req.tools).toEqual({ writeScope: [], allowBash: false })
    expect(req.provider?.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\//)
    expect(req.env?.MESHONAL_BRIDGE_TOKEN).toHaveLength(64)
    return { ok: true, finalText: 'OK', usage: { inputTokens: 2, outputTokens: 1 } }
  })
  const adapter: HarnessAdapter = { id: 'fake', displayName: 'fake', capabilities: { customProvider: true, providerProtocols: ['openai-responses'] }, available: async () => ({ ok: true }), run }
  const off: HarnessAdapter = { ...adapter, id: 'off', capabilities: {}, available: async () => ({ ok: false, reason: '本空间已停用' }) }
  const f = await fixture({ bridge, resolveRuntime: async stores => ({ stores, profiles: {}, harnesses: { fake: adapter, off }, knowledge: [], bridge }), getHarnesses: async () => [
    { id: 'fake', displayName: 'fake', source: 'plugin', available: true, capabilities: adapter.capabilities!, roles: [] },
    { id: 'off', displayName: 'off', source: 'plugin', available: false, reason: '本空间已停用', capabilities: {}, roles: [] },
  ] })
  f.config.providers = { chat: { protocol: 'openai-chat', baseURL: 'http://127.0.0.1:1' }, embed: { protocol: 'openai-chat' }, mixed: { protocol: 'gemini' } }
  f.config.models = { model: { provider: 'chat', id: 'raw' }, vector: { provider: 'embed', id: 'embed', kind: 'embedding' }, mixChat: { provider: 'mixed', id: 'chat' }, mixEmbed: { provider: 'mixed', id: 'embed', kind: 'embedding' } }
  await writeFile(join(f.stores.projectDir, 'meshonal.config.json'), JSON.stringify(f.config))
  const matrix = await (await f.request('/api/pairings')).json()
  expect(matrix).toHaveLength(6)
  expect(matrix).toContainEqual(expect.objectContaining({ harness: 'fake', provider: 'chat', status: 'bridge', protocol: 'openai-responses', upstream: 'openai-chat' }))
  expect(matrix).toContainEqual(expect.objectContaining({ harness: 'fake', provider: null, status: 'builtin' }))
  expect(matrix.filter((r: { harness: string }) => r.harness === 'off').every((r: { reason: string }) => r.reason === '本空间已停用')).toBe(true)
  const target = { kind: 'pairing', harness: 'fake', model: 'model' }
  expect((await f.request('/api/space/runtime/test', 'POST', { target })).status).toBe(400)
  expect(run).not.toHaveBeenCalled()
  const result = await (await f.request('/api/space/runtime/test', 'POST', { target, allowBilled: true })).json()
  expect(result).toMatchObject({ ok: true, billed: true, latencyMs: expect.any(Number) })
  expect(JSON.parse(result.detail)).toEqual({ pairing: { mode: 'bridge', protocol: 'openai-responses', upstream: 'openai-chat' }, usage: { inputTokens: 2, outputTokens: 1 } })
  const req = run.mock.calls[0]![0]
  expect((await fetch(req.provider!.baseURL + '/models', { headers: { authorization: `Bearer ${req.env!.MESHONAL_BRIDGE_TOKEN}` } })).status).toBe(404)
  await expect(readFile(join(req.cwd, 'anything'))).rejects.toThrow()
})
