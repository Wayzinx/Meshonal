import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runHead, runHeads } from './run-heads.js'
import { FsRunStore } from './fs-runs.js'
import type { RunState } from '../types.js'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'meshonal-heads-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
const state = (runId: string, status: RunState['status'], startedAt: string): RunState => ({
  runId, workflowId: 'flow', workflowVersion: '1', requirementId: 'req', status, startedAt, args: {}, expansions: [],
  nodes: { a: { id: 'a', status: 'succeeded', attempts: 1, outputs: [] } },
})

it('只给概要、按开始时间排；文件没变不重读，变了只重读那一个', async () => {
  const store = new FsRunStore(dir), workflow = { id: 'flow', title: '', version: '1', stages: [], nodes: [] }
  await store.create(state('run-b', 'running', '2026-12-02T00:00:00Z'), workflow)
  await store.create(state('run-a', 'succeeded', '2026-12-01T00:00:00Z'), workflow)
  await mkdir(join(dir, 'runs/.locks'), { recursive: true })
  expect(await runHeads(dir)).toEqual([
    { runId: 'run-a', workflowId: 'flow', workflowVersion: '1', requirementId: 'req', status: 'succeeded', startedAt: '2026-12-01T00:00:00Z', attempts: 1 },
    { runId: 'run-b', workflowId: 'flow', workflowVersion: '1', requirementId: 'req', status: 'running', startedAt: '2026-12-02T00:00:00Z', attempts: 1 },
  ])
  const read = vi.mocked(readFile)
  read.mockClear()
  await runHeads(dir)
  expect(read).not.toHaveBeenCalled()
  await store.save(state('run-b', 'failed', '2026-12-02T00:00:00Z'))
  read.mockClear()
  expect((await runHeads(dir)).map((head) => head.status)).toEqual(['succeeded', 'failed'])
  expect(read.mock.calls.map(([file]) => String(file)).filter((file) => file.endsWith('state.json'))).toEqual([join(dir, 'runs/run-b/state.json')])
})

it('上游改版让已成功的运行重新变成未完成：和完整读取同一个口径', async () => {
  const store = new FsRunStore(dir)
  await store.create(state('run-a', 'succeeded', '2026-12-01T00:00:00Z'), { id: 'flow', title: '', version: '1', stages: [], nodes: [] })
  expect((await runHead(join(dir, 'runs/run-a')))?.status).toBe('succeeded')
  await writeFile(join(dir, 'runs/run-a/invalidations.json'), JSON.stringify([{ cause: { workspace: 'req', path: 'spec.md', version: 2 }, readers: ['a'], nodes: { a: { attempts: 1 } } }]))
  expect((await runHead(join(dir, 'runs/run-a')))?.status).toBe('failed')
  expect((await store.get('run-a'))?.status).toBe('failed')
})

it('没有运行目录、运行被删掉都不报错', async () => {
  expect(await runHeads(join(dir, 'missing'))).toEqual([])
  expect(await runHead(join(dir, 'runs/none'))).toBeUndefined()
})
