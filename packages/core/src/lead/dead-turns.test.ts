import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import type { ProjectStores } from '../interfaces.js'
import type { RunState } from '../types.js'
import { settleDeadLeadTurns } from './dead-turns.js'

let root: string, stores: ProjectStores, requirementId: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'meshonal-dead-turns-'))
  stores = await initProject(root)
  requirementId = (await stores.workspaces.createRequirement({ title: '收尾' })).id
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
async function run(runId: string, workflowId: string, status: RunState['status'], pid?: number) {
  await stores.runs.create({ runId, workflowId, workflowVersion: '1', requirementId, status, startedAt: '2026-12-04T08:40:09.972Z', args: {}, expansions: [],
    kind: 'task', nodes: { lead: { id: 'lead', status: 'running', attempts: 1, outputs: [] } } }, { id: workflowId, title: '', version: '1', stages: [], nodes: [] })
  if (pid === undefined) return
  await mkdir(join(stores.meshonalDir, 'runs', runId), { recursive: true })
  await writeFile(join(stores.meshonalDir, 'runs', runId, 'lease.json'), JSON.stringify({ pid, host: hostname() }))
}

it('进程已退出的 Lead 回合记为失败，结束时间按最后一条事件；还活着的、能续跑的、已结束的都不动', async () => {
  // 2^30 以上的进程号不会分配出去
  await run('dead', 'lead', 'running', 2 ** 30)
  await run('gone', 'lead', 'running')
  await run('alive', 'lead', 'running', process.pid)
  await run('waiting', 'lead', 'waiting_human')
  await run('flow', 'release', 'running', 2 ** 30)
  await run('task', 'task:dev', 'running')
  await run('done', 'lead', 'succeeded')
  const last = await stores.events.append('dead', { type: 'harness.message', actor: { type: 'system', id: 'engine' }, nodeId: 'lead', data: { role: 'assistant', text: '说到一半' } })

  expect((await settleDeadLeadTurns(stores)).sort()).toEqual(['dead', 'gone'])
  expect(await stores.runs.get('dead')).toMatchObject({ status: 'failed', endedAt: last.ts, nodes: { lead: { status: 'failed', endedAt: last.ts, error: '执行它的进程已经退出，这一轮没有做完' } } })
  expect((await stores.events.read('dead')).at(-1)).toMatchObject({ type: 'run.finished', data: { status: 'failed' }, actor: { type: 'system', id: 'engine' } })
  expect((await stores.runs.get('gone'))?.endedAt).toBe('2026-12-04T08:40:09.972Z')
  for (const [id, status] of [['alive', 'running'], ['waiting', 'waiting_human'], ['flow', 'running'], ['task', 'running'], ['done', 'succeeded']]) expect((await stores.runs.get(id!))?.status).toBe(status)
  expect(await settleDeadLeadTurns(stores)).toEqual([])
})
