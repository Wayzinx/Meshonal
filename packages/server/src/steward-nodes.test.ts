import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  agent, createEngine, initProject, script, StewardAgent,
  type ChatRequest, type ChatResponse, type HarnessAdapter, type HarnessRequest, type HarnessResult, type StewardDelegation, type WorkflowDef,
} from '@meshonal/core'
import { createStewardDeps } from './steward-routes.js'

const cleanup: Array<() => Promise<unknown> | void> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })

/** 真引擎 + 假执行器：第一次调用停在 hold 里，等测试放行。 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-steward-nodes-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const stores = await initProject(root, { name: '商店' })
  await writeFile(join(root, 'meshonal.config.json'), JSON.stringify({ ...stores.config, members: [
    { id: 'alice', name: 'Alice', role: 'member' }, { id: 'reader', name: 'Reader', role: 'viewer' },
  ] }))
  const requirementId = (await stores.workspaces.createRequirement({ title: '导出支持月份' })).id
  const calls: HarnessRequest[] = []
  let release!: () => void
  const hold = new Promise<void>((resolve) => { release = resolve })
  let reply = (req: HarnessRequest): Partial<HarnessResult> => ({ finalText: `答：${req.prompt.slice(0, 40)}` })
  const harness: HarnessAdapter = {
    id: 'codex', displayName: 'Codex', capabilities: { resume: true }, available: async () => ({ ok: true }),
    async run(req, emit) {
      calls.push(req)
      emit({ type: 'started', sessionId: 's-1' })
      if (calls.length === 1) await Promise.race([hold, new Promise((resolve) => req.signal?.addEventListener('abort', resolve, { once: true }))])
      if (req.signal?.aborted) return { ok: false, finalText: '', sessionId: 's-1', error: 'aborted' }
      const result = { ok: true, sessionId: 's-1', finalText: '', ...reply(req) }
      if (result.finalText) emit({ type: 'message', role: 'assistant', text: result.finalText })
      return result
    },
  }
  const profiles = { dev: { role: 'dev', title: 'Dev', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'codex' } } }
  const engine = createEngine({ stores, harnesses: { codex: harness }, knowledge: [], profiles })
  const workflow: WorkflowDef = { id: 'deliver', title: '交付', version: '1', stages: [], nodes: [
    agent({ id: 'impl', role: 'dev', title: '实现', prompt: '按月份导出' }),
    script({ id: 'report', title: '收集', needs: ['impl'], run: () => ({}) }),
    agent({ id: 'review', role: 'dev', title: '复核', needs: ['report'], prompt: '复核一遍' }),
  ] }
  const deps = {
    ...createStewardDeps({ projectDir: root, nodeRuntime: (fresh) => ({ stores: fresh, profiles, harnesses: { codex: harness }, knowledge: [] }) }, 'alice'),
    leadTimeoutMs: 60,
  }
  const spaceId = (await deps.spaces())[0]!.id
  const space = await deps.open(spaceId)
  /** 总管第一轮调 ask_node，之后每轮照念收到的最后一条。 */
  const steward = (runId: string, input: Record<string, unknown>) => {
    const seen: string[] = []
    const chat = async (request: ChatRequest): Promise<ChatResponse> => {
      seen.push(request.messages.at(-1)!.content)
      return seen.length === 1
        ? { message: { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'ask_node', arguments: JSON.stringify({ spaceId, runId, ...input }) }] }, stopReason: 'tool_use' }
        : { message: { role: 'assistant', content: `第 ${seen.length} 轮` }, stopReason: 'end' }
    }
    const it = new StewardAgent({ ...deps, chat }, 'alice')
    cleanup.push(() => it.close())
    return { it, seen }
  }
  return { root, stores, requirementId, engine, workflow, calls, release, space, spaceId, deps, steward, answer: (next: typeof reply) => { reply = next } }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

const started = async (f: Fixture) => {
  const done = f.engine.start({ requirementId: f.requirementId, workflow: f.workflow })
  await vi.waitFor(() => expect(f.calls).toHaveLength(1))
  const runId = f.calls[0]!.env!.MESHONAL_RUN_ID!
  cleanup.push(async () => { f.release(); await f.engine.cancel(runId).catch(() => {}); await done.catch(() => {}) })
  await vi.waitFor(async () => expect((await f.stores.runs.get(runId))?.nodes.impl?.sessionRef?.sessionId).toBe('s-1'))
  return { runId, done }
}

it('节点在跑：排在手头这一轮后面，看完接着往下走；回复到了总管自动接着说', async () => {
  const f = await fixture()
  const { runId, done } = await started(f)
  const { it: steward, seen } = f.steward(runId, { nodeId: 'impl', message: '月份按自然月算' })
  const { thread, done: first } = await steward.post({ text: '跟它说月份按自然月算', context: [{ type: 'space', id: f.spaceId }] })
  const reply = await first
  expect(reply.error).toBeUndefined()
  expect(reply.delegations).toMatchObject([{ requirementId: f.requirementId, node: { runId, nodeId: 'impl', title: '实现' }, status: 'sent' }])
  expect(reply.tools?.[0]?.summary).toBe('转给节点：已发出，等节点「实现」做完手头这一轮')
  // 正文只多一句是谁转达的，记在让总管转话的人名下
  const [human] = (await f.stores.events.read(runId, { nodeId: 'impl' })).filter((event) => event.actor.type === 'human')
  expect(human).toMatchObject({ actor: { id: 'alice' }, data: { text: '月份按自然月算\n\n（由管家转达）' } })

  f.answer((req) => ({ finalText: req.prompt.startsWith('节点纠偏') ? '好，已改成自然月' : '做完了' }))
  f.release()
  expect((await done).status).toBe('succeeded')
  expect(f.calls[1]!.prompt).toContain('月份按自然月算')
  expect(f.calls[1]!.sessionId).toBe('s-1')
  await vi.waitFor(async () => expect((await steward.store.messages(thread.id)).map((message) => message.role)).toEqual(['user', 'steward', 'system', 'steward']), { timeout: 5000 })
  await steward.drain()
  const messages = await steward.store.messages(thread.id)
  expect(messages[1]!.delegations).toMatchObject([{ status: 'replied', reply: '好，已改成自然月' }])
  expect(messages[2]!.text).toBe(`节点「实现」已回复（${f.requirementId}）`)
  expect(seen.at(-1)).toContain('节点「实现」回复：好，已改成自然月')
  expect(seen.at(-1)).toContain('不要重复调用 ask_node')
}, 20_000)

it('节点已结束：接着原会话只读追问，当轮就带回回复，不动原来的运行', async () => {
  const f = await fixture()
  f.release()
  f.answer((req) => ({ finalText: req.readOnly ? '因为规格写的是自然月' : '做完了' }))
  const finished = await f.engine.start({ requirementId: f.requirementId, workflow: f.workflow })
  const events = (await f.stores.events.read(finished.runId)).length
  const steward = new StewardAgent({ ...f.deps, leadTimeoutMs: 5000 }, 'alice')
  cleanup.push(() => steward.close())
  const thread = await steward.store.createThread('追问', new Date().toISOString())
  const context = { threadId: thread.id, messageId: 'm', proposals: [], delegations: [] as StewardDelegation[] }
  const result = await steward.tools.call('ask_node', { spaceId: f.spaceId, runId: finished.runId, nodeId: 'impl', message: '为什么按自然月？' }, context)
  expect(result.data).toMatchObject({ status: 'replied', reply: '因为规格写的是自然月' })
  expect(result.citations).toEqual([expect.objectContaining({ label: '「实现」的会话', href: `/s/${encodeURIComponent(f.spaceId)}/run/${finished.runId}?node=impl&dtab=session` })])
  expect(f.calls.at(-1)).toMatchObject({ sessionId: 's-1', readOnly: true })
  expect((await f.stores.events.read(finished.runId)).length).toBe(events)
  // 转过的话能再查到，写明是哪个节点
  const listed = await steward.tools.call('list_delegations', {}, context)
  expect(listed.data).toMatchObject([{ node: { nodeId: 'impl', title: '实现' }, status: 'replied', prompt: '为什么按自然月？' }])
}, 20_000)

it('节点停下时还没轮到这句话：回执写明没看到，不会一直挂着', async () => {
  const f = await fixture()
  const { runId, done } = await started(f)
  const nodes = f.space.nodes!, target = { runId, nodeId: 'impl' }
  const sent = await nodes.send(target, '改用 v2')
  expect(await nodes.receipt(target, sent.messageId)).toMatchObject({ status: 'sent' })
  await expect(nodes.send(target, '再补一句')).rejects.toMatchObject({ status: 409 })
  await f.engine.cancel(runId)
  await done.catch(() => {})
  expect(await nodes.receipt(target, sent.messageId)).toMatchObject({ status: 'refused', reply: expect.stringContaining('没有看到') })
}, 20_000)

it('没有执行者可以回话、没权限、认不出的节点：不发，说清原因和该找谁', async () => {
  const f = await fixture()
  const { runId } = await started(f)
  const nodes = f.space.nodes!
  await expect(nodes.send({ runId, nodeId: 'report' }, '你好')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('不是 Agent 在做') })
  await expect(nodes.send({ runId, nodeId: 'review' }, '你好')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('还没开始') })
  await expect(nodes.send({ runId, nodeId: 'nope' }, '你好')).rejects.toMatchObject({ status: 404 })
  await expect(nodes.send({ runId, nodeId: 'impl' }, '字'.repeat(4001))).rejects.toMatchObject({ status: 400 })
  expect(await nodes.receipt({ runId, nodeId: 'impl' }, 'uncertain-1')).toBeUndefined()
  const reader = await createStewardDeps({ projectDir: f.root }, 'reader').open(f.spaceId)
  await expect(reader.nodes!.send({ runId, nodeId: 'impl' }, '你好')).rejects.toThrow('member')
  // 明确没发出去的不留回执
  const steward = new StewardAgent(f.deps, 'alice')
  cleanup.push(() => steward.close())
  const thread = await steward.store.createThread('转话', new Date().toISOString())
  const delegations: StewardDelegation[] = []
  await expect(steward.tools.call('ask_node', { spaceId: f.spaceId, runId, nodeId: 'review', message: '你好' }, { threadId: thread.id, messageId: 'm', proposals: [], delegations })).rejects.toThrow('还没开始')
  expect(delegations).toEqual([])
  expect(await steward.tools.delegations.list()).toEqual([])
  expect(f.calls).toHaveLength(1)
}, 20_000)

it('服务重启后接着等：节点回复了照样带回来', async () => {
  const f = await fixture()
  const { runId, done } = await started(f)
  const before = f.steward(runId, { nodeId: 'impl', message: '改用 v2' })
  const { thread, done: first } = await before.it.post({ text: '让它改用 v2', context: [{ type: 'space', id: f.spaceId }] })
  await first
  before.it.close()
  await before.it.drain()

  const seen: string[] = []
  const after = new StewardAgent({ ...f.deps, chat: async (request) => { seen.push(request.messages.at(-1)!.content); return { message: { role: 'assistant', content: '节点改好了' }, stopReason: 'end' } } }, 'alice')
  cleanup.push(() => after.close())
  await after.ready
  f.answer(() => ({ finalText: '已改用 v2' }))
  f.release()
  await done
  await vi.waitFor(async () => expect((await after.store.messages(thread.id)).at(-1)).toMatchObject({ role: 'steward', text: '节点改好了', status: 'done' }), { timeout: 5000 })
  expect(seen).toHaveLength(1)
  expect(seen[0]).toContain('已改用 v2')
}, 20_000)
