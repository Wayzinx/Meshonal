import { afterEach, expect, it, vi } from 'vitest'
import { DispatchQueue, INTERACTIVE, type DispatchSlot } from './dispatch-queue.js'

afterEach(() => vi.useRealTimers())
const entry = (title: string) => ({ title })
const first = (...harnesses: string[]) => (load: (id: string) => { full: boolean }) => harnesses.find(id => !load(id).full)
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

it('空间满了就排队，空出名额先给卡住后续步骤多的', async () => {
  const queue = new DispatchQueue()
  queue.configure({ space: 1 })
  const running = queue.enter({ entry: entry('在跑'), priority: 0, pick: first('codex') }).slot as DispatchSlot
  const done: string[] = []
  const wait = (title: string, priority: number) => {
    const ticket = queue.enter({ entry: entry(title), priority, pick: first('codex') })
    expect(ticket).toHaveProperty('reason', '空间里已有 1 个 Agent 在跑（上限 1）')
    return Promise.resolve(ticket.slot).then(slot => { done.push(title); return slot })
  }
  const leaf = wait('末尾一步', 0), trunk = wait('卡住五步', 5)
  expect(queue.view().waiting.map(item => item.title)).toEqual(['卡住五步', '末尾一步'])
  running.release()
  ;(await trunk).release()
  ;(await leaf).release()
  expect(done).toEqual(['卡住五步', '末尾一步'])
  expect(queue.view().space).toEqual({ active: 0, limit: 1 })
})

it('等得久的会往前排，小任务不会一直轮不到', () => {
  vi.useFakeTimers({ now: 0 })
  const queue = new DispatchQueue()
  queue.configure({ space: 1 })
  queue.enter({ entry: entry('在跑'), priority: 0, pick: first('codex') })
  queue.enter({ entry: entry('先来的小任务'), priority: 0, pick: first('codex') })
  vi.setSystemTime(6 * 60_000)
  queue.enter({ entry: entry('后来的大任务'), priority: 5, pick: first('codex') })
  expect(queue.view().waiting.map(item => item.title)).toEqual(['先来的小任务', '后来的大任务'])
})

it('执行器排满时等它或等别的先空出来；上限调大立刻放行', async () => {
  const queue = new DispatchQueue()
  queue.configure({ harness: { codex: 1, trae: 1 } })
  const codex = queue.enter({ entry: entry('一'), priority: 0, pick: first('codex') }).slot as DispatchSlot
  const trae = queue.enter({ entry: entry('二'), priority: 0, pick: first('trae') }).slot as DispatchSlot
  const third = queue.enter({ entry: entry('三'), priority: 0, pick: first('codex', 'trae') })
  expect(third).toHaveProperty('reason', '能用的执行器都排满了')
  trae.release()
  expect((await third.slot).harness).toBe('trae')
  const fourth = queue.enter({ entry: entry('四'), priority: 0, pick: first('codex') })
  queue.configure({ harness: { codex: 2 } })
  expect((await fourth.slot).harness).toBe('codex')
  codex.release()
})

it('对话不排队但占名额；等人回话时让出名额，回来不用重排', async () => {
  const queue = new DispatchQueue()
  queue.configure({ space: 1 })
  const chat = queue.enter({ entry: entry('Lead 回合'), priority: INTERACTIVE, pick: first('codex') }).slot as DispatchSlot
  let reply!: () => void
  const turn = queue.interactive(entry('管家对话'), 'trae', () => new Promise<void>(resolve => { reply = resolve }))
  expect(queue.view().space).toEqual({ active: 2, limit: 1 })
  const node = queue.enter({ entry: entry('节点'), priority: 0, pick: first('codex') })
  expect(node).toHaveProperty('reason')
  reply(); await turn
  await settle()
  expect(queue.view().waiting).toHaveLength(1)
  let answer!: () => void
  const paused = chat.yield(() => new Promise<void>(resolve => { answer = resolve }))
  const slot = await node.slot
  answer(); await paused
  expect(queue.view().space).toEqual({ active: 2, limit: 1 })
  chat.release(); slot.release()
  expect(queue.view().space.active).toBe(0)
})

it('排队时取消就退出队列，不占名额', async () => {
  const queue = new DispatchQueue()
  queue.configure({ space: 1 })
  const running = queue.enter({ entry: entry('在跑'), priority: 0, pick: first('codex') }).slot as DispatchSlot
  const abort = new AbortController()
  const ticket = queue.enter({ entry: entry('要取消的'), priority: 0, pick: first('codex'), signal: abort.signal })
  abort.abort(new Error('运行已取消'))
  await expect(ticket.slot).rejects.toThrow('运行已取消')
  running.release()
  expect(queue.view()).toMatchObject({ space: { active: 0 }, waiting: [] })
})
