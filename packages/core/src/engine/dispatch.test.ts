import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent } from '../dsl.js'
import { initProject } from '../store/project.js'
import type { AgentProfile, EventPayloads, HarnessAdapter, HarnessResult, HarnessSelector, NodeDef, RunState, WorkflowDefinition } from '../types.js'
import { blockedSteps } from './dispatch.js'
import { dispatchQueue } from './dispatch-queue.js'
import { dispatchTally, listDispatchTallies, recordDispatch } from './dispatch-record.js'
import { createEngine } from './index.js'
import { Semaphore } from './process.js'
import { writeCachedQuotaSnapshot } from './quota-guard.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
const ok: HarnessResult = { ok: true, finalText: '完成' }
const work = (id: string, needs?: string[]) => agent({ id, title: id, role: 'dev', prompt: '做', ...(needs ? { needs } : {}) })
const workflow = (nodes: NodeDef[]): WorkflowDefinition => ({ id: 'dispatch', title: '派活', version: '1', stages: [], nodes })

async function fixture(harness: HarnessSelector, run: Record<string, () => Promise<HarnessResult>> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-dispatch-')); roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '派活' })).id
  const calls: string[] = []
  const adapter = (id: string): HarnessAdapter => ({ id, displayName: id, available: async () => ({ ok: true }), run: async () => { calls.push(id); return run[id]?.() ?? ok } })
  const profile: AgentProfile = { role: 'dev', title: '开发', description: '', instructions: '', skills: [], writeScope: ['**'], harness }
  const deps = { stores, profiles: { dev: profile }, harnesses: Object.fromEntries(['a', 'b', 'c'].map(id => [id, adapter(id)])), knowledge: [] }
  const start = (nodes = [work('step')]) => createEngine(deps).start({ requirementId, workflow: workflow(nodes) })
  const events = async <T extends 'dispatch.decided' | 'dispatch.waiting'>(state: RunState, type: T) =>
    (await stores.events.read(state.runId, { types: [type] })).map(event => event.data as EventPayloads[T])
  return { stores, calls, start, events, meshonalDir: stores.meshonalDir }
}

it('主选在这个角色上连着失败就换备用，事件里写明每个候选的得分和理由', async () => {
  const f = await fixture({ harness: 'a', fallback: [{ harness: 'b' }] })
  for (let i = 0; i < 3; i++) await recordDispatch(f.meshonalDir, { role: 'dev', harness: 'a' }, false)
  const state = await f.start()
  expect(state.status).toBe('succeeded')
  expect(f.calls).toEqual(['b'])
  const [decision] = await f.events(state, 'dispatch.decided')
  expect(decision).toMatchObject({ position: 1, strategy: 'auto' })
  expect(decision!.candidates.map(item => item.harness)).toEqual(['b', 'a'])
  expect(decision!.candidates[1]!.factors).toContainEqual(expect.objectContaining({ name: 'record', detail: '这个角色最近 3 次成了 0 次' }))
  expect(await dispatchTally(f.meshonalDir, { role: 'dev', harness: 'b' })).toEqual({ ok: 1, total: 1 })
})

it('活没干好记进成绩，登录失败这类环境问题不记', async () => {
  const f = await fixture({ harness: 'a', fallback: [{ harness: 'b' }] }, { a: async () => ({ ok: false, finalText: '', error: '401 Unauthorized' }), b: async () => ({ ok: false, finalText: '', error: '用例 TC-1 未通过' }) })
  expect((await f.start()).status).toBe('failed')
  expect(f.calls).toEqual(['a', 'b'])
  expect(await listDispatchTallies(f.meshonalDir)).toEqual([{ role: 'dev', harness: 'b', ok: 0, total: 1 }])
})

it('写了空备用就只用这一个，接上空间默认只对没写备用的角色生效', async () => {
  const down = { a: async () => ({ ok: false, finalText: '', error: '401 Unauthorized' }) }
  const only = await fixture({ harness: 'a', fallback: [] }, down)
  only.stores.config.scheduling = { harness: { harness: 'c' } }
  expect((await only.start()).status).toBe('failed')
  expect(only.calls).toEqual(['a'])
  const open = await fixture({ harness: 'a' }, down)
  open.stores.config.scheduling = { harness: { harness: 'c' } }
  expect((await open.start()).status).toBe('succeeded')
  expect(open.calls).toEqual(['a', 'c'])
})

it('空间名额满时节点排队：写事件、挂在节点上，等到了再派', async () => {
  const f = await fixture({ harness: 'a' })
  f.stores.config.scheduling = { limits: { space: 1 } }
  const queue = dispatchQueue(f.meshonalDir)
  let finish!: () => void
  const chat = queue.interactive({ title: '总管对话' }, 'b', () => new Promise<void>(resolve => { finish = resolve }))
  const running = f.start()
  await expect.poll(() => queue.view().waiting.map(item => item.title)).toEqual(['step'])
  expect(f.calls).toEqual([])
  finish(); await chat
  const state = await running
  expect(state.status).toBe('succeeded')
  expect(state.nodes.step!.waiting).toBeUndefined()
  expect(await f.events(state, 'dispatch.waiting')).toMatchObject([{ kind: 'slot', reason: '空间里已有 1 个 Agent 在跑（上限 1）' }])
  expect(queue.view().space.active).toBe(0)
})

it('主选排满时先用空着的备用，不干等', async () => {
  const f = await fixture({ harness: 'a', fallback: [{ harness: 'b' }] })
  f.stores.config.scheduling = { limits: { harness: { a: 1 } } }
  let finish!: () => void
  const chat = dispatchQueue(f.meshonalDir).interactive({ title: '总管对话' }, 'a', () => new Promise<void>(resolve => { finish = resolve }))
  const state = await f.start()
  finish(); await chat
  expect(f.calls).toEqual(['b'])
  const [decision] = await f.events(state, 'dispatch.decided')
  expect(decision!.candidates[1]!.factors).toContainEqual({ name: 'load', points: -30, detail: '已排满（1/1）' })
})

it('额度快照显示用完了就先派给别人，不去撞一次', async () => {
  const f = await fixture({ harness: 'a', fallback: [{ harness: 'b' }] })
  await writeCachedQuotaSnapshot(f.meshonalDir, { capturedAt: new Date().toISOString(), agents: [{ harness: 'a', displayName: 'a', status: 'ok', pools: [
    { id: 'main', label: '主额度', windows: [{ id: '5h', label: '5 小时', remainingPct: 0, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] }] }] } as unknown as Parameters<typeof writeCachedQuotaSnapshot>[1])
  const state = await f.start()
  expect(f.calls).toEqual(['b'])
  expect((await f.events(state, 'dispatch.decided'))[0]!.candidates[1]).toMatchObject({ harness: 'a', excluded: expect.stringContaining('额度已用完，预计') })
})

it('按顺序派时不看成绩', async () => {
  const f = await fixture({ harness: 'a', fallback: [{ harness: 'b' }] })
  f.stores.config.scheduling = { strategy: 'ordered' }
  for (let i = 0; i < 5; i++) await recordDispatch(f.meshonalDir, { role: 'dev', harness: 'a' }, false)
  await f.start()
  expect(f.calls).toEqual(['a'])
})

it('成绩只留最近 20 次', async () => {
  const f = await fixture({ harness: 'a' })
  for (let i = 0; i < 25; i++) await recordDispatch(f.meshonalDir, { role: 'dev', harness: 'a' }, i >= 10)
  expect(await dispatchTally(f.meshonalDir, { role: 'dev', harness: 'a' })).toEqual({ ok: 15, total: 20 })
})

it('没有成绩缓存的老空间从已有运行里补：环境问题不算，同一次尝试只算一次', async () => {
  let turn = 0
  const f = await fixture({ harness: 'a', fallback: [{ harness: 'b' }] }, { a: async () => (turn++ ? { ok: false, finalText: '', error: '401 Unauthorized' } : ok) })
  await f.start()
  await f.start([{ ...work('step'), outputs: [{ path: 'report.md' }] }])
  const old = await mkdtemp(join(tmpdir(), 'meshonal-old-')); roots.push(old)
  await cp(join(f.meshonalDir, 'runs'), join(old, 'runs'), { recursive: true })
  expect(await listDispatchTallies(old)).toEqual([{ role: 'dev', harness: 'a', ok: 1, total: 1 }, { role: 'dev', harness: 'b', ok: 0, total: 1 }])
})

it('卡住的后续步骤直接间接都算，循环里的连容器后面的一起算', () => {
  const graph = new Map(Object.entries({
    a: { def: { needs: [] } }, b: { def: { needs: ['a'] } }, c: { def: { needs: ['b'] } }, d: { def: { needs: [] } },
    loop: { def: { needs: ['a'] } }, 'loop/x': { def: { needs: [] }, parent: 'loop' }, 'loop/y': { def: { needs: ['loop/x'] }, parent: 'loop' }, e: { def: { needs: ['loop'] } },
  })) as unknown as Parameters<typeof blockedSteps>[0]
  expect(['a', 'b', 'c', 'd', 'loop/x', 'loop/y'].map(id => blockedSteps(graph, id))).toEqual([4, 1, 0, 0, 2, 1])
})

it('单次运行的名额也先给卡住步骤多的；干等时让出名额', async () => {
  const semaphore = new Semaphore(1)
  const order: string[] = []
  let open!: () => void
  const gate = new Promise<void>(resolve => { open = resolve })
  const first = semaphore.use(async () => { await gate; order.push('在跑的') })
  const leaf = semaphore.use(async () => { order.push('末尾一步') }, 0)
  const trunk = semaphore.use(async () => { order.push('卡住三步') }, 3)
  open(); await Promise.all([first, leaf, trunk])
  expect(order).toEqual(['在跑的', '卡住三步', '末尾一步'])
  let wake!: () => void
  const waiting = semaphore.use(() => semaphore.yield(() => new Promise<void>(resolve => { wake = resolve })))
  await semaphore.use(async () => { order.push('趁它在等') })
  wake(); await waiting
  expect(order.at(-1)).toBe('趁它在等')
})
