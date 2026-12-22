import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FsEventStore, eventLogSizes, lastEventSeq, watchRunAppends } from './fs-events.js'
import { notifyAppended, subscribeJsonLines } from './jsonl-tail.js'

let dir: string
// 定时兜底停掉：只剩"写的人叫醒"这一条路
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'meshonal-tail-')); vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }) })
afterEach(async () => { vi.useRealTimers(); await rm(dir, { recursive: true, force: true }) })
const actor = { type: 'system', id: 'test' } as const

it('本进程写的事件不等轮询就推到；连着写的一起到，顺序不变；取消后不再推', async () => {
  const events = new FsEventStore(dir), seen: number[] = []
  const stop = events.subscribe('run-a', (event) => { seen.push(event.seq) })
  for (let i = 0; i < 20; i++) await events.append('run-a', { type: 'log', actor, data: { level: 'info', message: String(i) } })
  await vi.waitFor(() => expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 1)))
  stop()
  await events.append('run-a', { type: 'log', actor, data: { level: 'info', message: '取消后' } })
  await new Promise((resolve) => setTimeout(resolve, 120))
  expect(seen).toHaveLength(20)
})

it('别的进程直接追加的靠定时兜底跟上；叫醒没人盯的文件不出错', async () => {
  const file = join(dir, 'a.jsonl'), seen: unknown[] = []
  const stop = subscribeJsonLines(file, (line) => { seen.push(line) })
  await appendFile(file, '{"n":1}\n')
  await vi.advanceTimersByTimeAsync(1000)
  await vi.waitFor(() => expect(seen).toEqual([{ n: 1 }]))
  notifyAppended(join(dir, 'other.jsonl'))
  stop()
})

it('按空间收到追加通知；日志大小和末尾序号不打开全文就能拿到', async () => {
  const events = new FsEventStore(dir), heard: string[] = []
  const stop = watchRunAppends(dir, (runId, type) => { heard.push(`${runId}:${type}`) })
  await events.append('run-a', { type: 'log', actor, data: { level: 'info', message: '一' } })
  await new FsEventStore(join(dir, 'other')).append('run-b', { type: 'log', actor, data: { level: 'info', message: '别的空间' } })
  await events.append('run-a', { type: 'run.finished', actor, data: { status: 'succeeded' } })
  stop()
  await events.append('run-a', { type: 'log', actor, data: { level: 'info', message: '取消后' } })
  expect(heard).toEqual(['run-a:log', 'run-a:run.finished'])
  expect([...(await eventLogSizes(dir)).keys()]).toEqual(['run-a'])
  expect(lastEventSeq(dir, 'run-a')).toBe(3)
  expect(lastEventSeq(dir, 'run-none')).toBe(0)
  expect(await eventLogSizes(join(dir, 'missing'))).toEqual(new Map())
})
