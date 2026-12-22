import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as httpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createNativeHarness } from '@meshonal/harness'
import {
  createEngine, initProject, observeModelCall, ReplayRecorder, StewardStore, type AgentProfile, type ChatRequest,
  type EngineDeps, type LabReport, type LabSource, type LabWorkflow, type ReplayChatAdapter,
} from '@meshonal/core'
import { createServer, type RunningServer } from './index.js'

const roots: string[] = [], servers: RunningServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const workflow: LabWorkflow = {
  nodes: [{ id: 'source', x: 0, y: 0, kind: 'input' }, { id: 'run', x: 1, y: 1, kind: 'agent' },
    { id: 'rule', x: 2, y: 2, kind: 'includes', value: '正确' }, { id: 'done', x: 3, y: 3, kind: 'aggregate' }],
  edges: [{ source: 'source', target: 'run' }, { source: 'run', target: 'rule' }, { source: 'rule', target: 'done' }],
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-eval-lab-http-'))
  roots.push(dir)
  const stores = await initProject(dir)
  const harness: ReplayChatAdapter = {
    id: 'local', displayName: '本地测试', capabilities: { readOnly: true }, available: async () => ({ ok: true }),
    run: async (request, emit) => {
      const input: ChatRequest = { model: 'local-model', messages: [{ role: 'system', content: 'password=private-string' }, { role: 'user', content: request.prompt }] }
      const response = await observeModelCall(input, async () => ({ message: { role: 'assistant', content: '初次回复' }, stopReason: 'end' }))
      emit({ type: 'tool_call', phase: 'end', tool: 'look', input: '{}', ok: false, output: '暂不可用' })
      return { ok: true, finalText: response.message.content }
    },
    chatForReplay: async (req, input) => {
      expect(req).toMatchObject({ readOnly: true, tools: { allowBash: false, writeScope: [] } })
      expect(req.cwd).not.toBe(dir)
      if (input.messages.some(m => m.content.includes('等待中止'))) {
        await new Promise<void>((_, reject) => req.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      }
      const content = input.messages[0]!.content.includes('修正') ? '正确' : '缺少事实'
      return { message: { role: 'assistant', content }, stopReason: 'end' }
    },
  }
  const dev: AgentProfile = { role: 'dev', title: '开发', description: '', instructions: '', harness: { harness: 'local' }, skills: [], writeScope: [] }
  const deps: EngineDeps = { stores, harnesses: { local: harness }, profiles: { dev }, knowledge: [] }
  const server = await createServer({ projectDir: dir, port: 0, resolveRuntime: (stores) => ({ ...deps, stores }) })
  servers.push(server)
  const api = async (path: string, data?: unknown, id = 'alice', expected = 200, method = data === undefined ? 'GET' : 'POST') => {
    const response = await fetch(server.url + '/api/eval/lab' + path, {
      method, headers: { 'content-type': 'application/json', 'x-meshonal-user': id },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    const result = await response.json()
    expect(response.status, JSON.stringify(result).slice(0, 500)).toBe(expected)
    if (expected === 200) expect(response.headers.get('cache-control')).toContain('no-store')
    return result
  }
  return { deps, stores, api }
}

function plan(source: LabSource) {
  return { origin: source.origin, fingerprint: source.fingerprint, stepId: source.context.steps[0]!.id,
    mode: 'single', agents: [{ harness: 'local' }], repeats: 1, edits: [], instruction: '修正', workflow }
}

it('从正常引擎节点采集真实请求、定位错误、运行对照、读回历史与复用流程', async () => {
  const { deps, stores, api } = await setup()
  const req = await stores.workspaces.createRequirement({ title: '回放验收' })
  const run = await createEngine(deps).start({ requirementId: req.id, workflow: { id: 'flow', title: '测试', version: '1', stages: [], nodes: [
    { kind: 'agent', id: 'write', title: '开发', role: 'dev', prompt: '请回答' },
  ] } })
  const origin = { kind: 'node', runId: run.runId, nodeId: 'write' }
  const source: LabSource = await api('/source', { origin })
  expect(source.context.steps[0]).toMatchObject({ level: 'model', model: 'local-model', masked: true, signals: [{ label: '工具失败 · look' }] })
  expect(JSON.stringify(source)).not.toContain('private-string')
  await api('/reports', { ...plan(source), fingerprint: 'stale' }, 'alice', 409)
  await api('/templates', { name: '不可执行', workflow: { ...workflow, edges: [] } }, 'alice', 400)
  const template = await api('/templates', { name: '我的断言', workflow })
  expect(await api('/templates')).toEqual([template])
  expect(await api('/templates', undefined, 'bob')).toEqual([])
  const job = await api('/reports', plan(source))
  expect(job.total).toBe(2)
  await vi.waitFor(async () => {
    const report: LabReport = await api('/reports/' + job.id)
    expect(report.status, JSON.stringify(report.trials)).toBe('completed')
    expect(report.trials.map(t => t.verdict?.outcome)).toEqual(['fail', 'pass'])
  }, { timeout: 5000 })
  expect(await api('/reports')).toMatchObject([{ id: job.id, status: 'completed', completed: 2 }])
  await api('/reports/' + job.id, undefined, 'bob', 404)
  expect(await api('/source', { origin })).toEqual(source)
})

it('个人与总管回复只从相应目录取，不能伪造用户或跨线程取快照', async () => {
  const { stores, api } = await setup()
  for (const scope of ['space', 'personal']) {
    const store = new StewardStore(scope === 'space' ? join(stores.meshonalDir, 'space-steward') : join(stores.meshonalDir, 'steward', 'alice'))
    const at = new Date().toISOString()
    const thread = await store.createThread(scope, at)
    const origin = { kind: 'message', scope, threadId: thread.id, messageId: 'reply' }
    await store.saveMessage({ id: 'reply', role: 'steward', threadId: thread.id, at, text: '历史回复', status: 'done' })
    const recorder = new ReplayRecorder()
    recorder.begin({ messages: [{ role: 'user', content: scope }], model: 'test' }, 'model')
    await store.saveReplayContext('reply', recorder.context)
    const source = await api('/source', { origin })
    expect(source.context).toEqual(JSON.parse(JSON.stringify(recorder.context)))
    await api('/source', { origin: { ...origin, threadId: 'unknown' } }, 'alice', 404)
    if (scope === 'personal') await api('/source', { origin: { ...origin, userId: 'alice' } }, 'bob', 404)
    const job = await api('/reports', plan(source))
    await vi.waitFor(async () => expect((await api('/reports/' + job.id)).status).toBe('completed'))
    const branch = { kind: 'trial', reportId: job.id, variant: 'A+', repeat: 1 }
    const again: LabSource = await api('/source', { origin: branch })
    expect(again.personal).toBe(scope === 'personal' || undefined)
    expect(Object.values(again.context.parts).some(p => p.kind === 'message' && p.value.content === '修正')).toBe(true)
    await api('/source', { origin: branch }, 'bob', 404)
    await api('/source', { origin: { ...branch, repeat: 2 } }, 'alice', 404)
    const next = await api('/reports', { ...plan(again), instruction: '再次校对' })
    await vi.waitFor(async () => expect((await api('/reports/' + next.id)).status).toBe('completed'))
    expect(await api('/source', { origin: branch })).toEqual(again)
    await api('/reports/' + job.id, undefined, 'bob', 404, 'DELETE')
    expect(await api('/reports/' + job.id, undefined, 'alice', 200, 'DELETE')).toEqual({ deleted: true })
    await api('/source', { origin: branch }, 'alice', 404)
    expect((await api('/reports/' + next.id)).status).toBe('completed')
    expect(await api('/source', { origin })).toEqual(source)
  }
})

it('长任务可中止，只允许本人操作', async () => {
  const { api } = await setup()
  const source = await api('/source', { origin: { kind: 'prompt', prompt: '等待中止' } })
  const job = await api('/reports', plan(source))
  await api('/reports/' + job.id + '/cancel', {}, 'bob', 404)
  await api('/reports/' + job.id, undefined, 'alice', 409, 'DELETE')
  await api('/reports/' + job.id + '/cancel', {})
  await vi.waitFor(async () => expect((await api('/reports/' + job.id)).status).toBe('cancelled'))
})

it('多空间个人管家经标准 HTTP 适配器回放，同名工具按参数复用，两个模型各自拿到对应的回执', async () => {
  type Call = { model: string; messages: Array<{ role: string; content: string; tool_call_id?: string }>; tools: unknown[] }
  const calls: Call[] = []
  const provider = httpServer((request, response) => {
    if (request.method === 'HEAD') return response.writeHead(200).end()
    void (async () => {
      const bytes: Buffer[] = []
      for await (const chunk of request) bytes.push(Buffer.from(chunk))
      const call: Call = JSON.parse(Buffer.concat(bytes).toString())
      calls.push(call)
      const done = call.messages.at(-1)?.role === 'tool'
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ choices: [{ finish_reason: done ? 'stop' : 'tool_calls', message: done
        ? { role: 'assistant', content: call.model === 'model-b' ? '正确' : '请补充' }
        : { role: 'assistant', content: '', tool_calls: [{ id: 'call-' + calls.length, type: 'function',
          function: { name: 'list_spaces', arguments: '{}' } }] } }] }))
    })().catch(() => response.writeHead(500).end())
  })
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
  try {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-eval-lab-spaces-'))
    roots.push(dir)
    for (const id of ['alpha', 'beta']) {
      const stores = await initProject(join(dir, id))
      const port = (provider.address() as { port: number }).port
      await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({
        ...stores.config, space: { id }, providers: { local: { protocol: 'openai-chat', baseURL: 'http://127.0.0.1:' + port + '/v1' } },
        models: { a: { provider: 'local', id: 'model-a' }, b: { provider: 'local', id: 'model-b' } },
        steward: { harness: { harness: 'native', model: 'a' } },
      }))
    }
    const server = await createServer({ spacesDir: dir, port: 0, resolveRuntime: stores => ({
      stores, harnesses: { native: createNativeHarness({ providers: stores.config.providers!, models: stores.config.models! }) }, profiles: {}, knowledge: [],
    }) })
    servers.push(server)
    const api = async (path: string, data?: unknown, expected = 200) => {
      const response = await fetch(server.url + '/api' + path, { method: data ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', 'x-meshonal-user': 'alice' }, body: JSON.stringify(data) })
      const result = await response.json()
      expect(response.status, JSON.stringify(result).slice(0, 200)).toBe(expected)
      return result
    }
    const { thread } = await api('/steward/threads', { text: '请查看可访问的空间' })
    const reply = await vi.waitFor(async () => {
      const detail = await api('/steward/threads/' + thread.id)
      const message = detail.messages.find((m: { role: string }) => m.role === 'steward')
      expect(message?.status, message?.error).toBe('done')
      return message
    }, { timeout: 5000 })
    const base = '/s/beta/eval/lab'
    const source: LabSource = await api(base + '/source', { origin: { kind: 'message', scope: 'personal', threadId: thread.id, messageId: reply.id } })
    expect(source.context.steps).toHaveLength(2)
    expect(calls).toHaveLength(2)
    const job = await api(base + '/reports', { ...plan(source), mode: 'continue', instruction: undefined,
      agents: ['a', 'b'].map(model => ({ harness: 'native', model })) })
    const report: LabReport = await vi.waitFor(async () => {
      const data = await api(base + '/reports/' + job.id)
      expect(data.status, data.trials.at(-1)?.error).toBe('completed')
      return data
    }, { timeout: 5000 })
    expect(report.trials.map(t => t.verdict?.outcome)).toEqual(['fail', 'pass'])
    expect(calls.map(c => c.model)).toEqual(['model-a', 'model-a', 'model-a', 'model-a', 'model-b', 'model-b'])
    expect(calls[2]!.messages).toEqual(calls[0]!.messages)
    expect(calls[4]!.tools).toEqual(calls[0]!.tools)
    for (const i of [3, 5]) expect(calls[i]!.messages.at(-1)).toMatchObject({
      role: 'tool', content: calls[1]!.messages.at(-1)!.content, tool_call_id: 'call-' + i,
    })
    await api('/s/alpha/eval/lab/reports/' + job.id, undefined, 404)
  } finally {
    await new Promise<void>(resolve => { provider.close(() => resolve()); provider.closeAllConnections() })
  }
})

