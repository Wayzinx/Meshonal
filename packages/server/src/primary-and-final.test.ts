import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { initProject, type RunState, type WorkflowSnapshot } from '@meshonal/core'
import { createServer } from './index.js'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn() })

it('需求页接口按主流程隔离阶段与终态、分层标记运行角色，并支持文档最终版标签与草稿隔离', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-primary-final-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const stores = await initProject(root)
  const req = await stores.workspaces.createRequirement({ id: 'REQ-99', title: 'OpenAPI 测试需求' })

  const refV1 = await stores.workspaces.writeArtifact({
    ref: { workspace: req.id, path: 'test-plan/plan.md' },
    content: '# 测试方案 v1', kind: 'test-plan', author: { type: 'system', id: 'seed' },
  })
  await stores.workspaces.writeArtifact({
    ref: { workspace: req.id, path: 'test-plan/alt-plan.md' },
    content: '# 备选方案 v1', kind: 'test-plan', author: { type: 'system', id: 'seed' },
  })

  const mainSnap: WorkflowSnapshot = {
    id: 'main-qa', title: '全流程测试主线', version: '1.0.0',
    stages: [{ id: 'review', title: '用例评审' }, { id: 'exec', title: '执行测试' }],
    nodes: [
      { id: 'n-review', kind: 'script', title: '评审', stage: 'review', needs: [] },
      { id: 'n-exec', kind: 'script', title: '执行', stage: 'exec', needs: ['n-review'] },
    ],
  }
  const subSnap: WorkflowSnapshot = {
    id: 'sub-s12', title: 'S12 参数校验', version: '0.1.0',
    stages: [{ id: 's12', title: 'S12 参数校验' }],
    nodes: [{ id: 'run-s12', kind: 'script', title: '执行 S12', stage: 's12', needs: [] }],
  }

  const mainRun: RunState = {
    runId: 'run-20261123-100000-0001', workflowId: 'main-qa', workflowVersion: '1.0.0',
    requirementId: req.id, status: 'failed', startedAt: '2026-11-23T10:00:00Z', args: {}, expansions: [],
    nodes: {
      'n-review': { id: 'n-review', status: 'succeeded', attempts: 1, outputs: [refV1] },
      'n-exec': { id: 'n-exec', status: 'succeeded', attempts: 1, inputs: [refV1], outputs: [] },
    },
  }
  const subRun: RunState = {
    runId: 'run-20261123-110000-0002', workflowId: 'sub-s12', workflowVersion: '0.1.0',
    requirementId: req.id, status: 'succeeded', startedAt: '2026-11-23T11:00:00Z', args: {}, expansions: [],
    nodes: { 'run-s12': { id: 'run-s12', status: 'succeeded', attempts: 1, outputs: [] } },
  }
  const leadRun: RunState = {
    runId: 'run-20261123-120000-0003', workflowId: 'lead', workflowVersion: '1', kind: 'task',
    requirementId: req.id, status: 'succeeded', startedAt: '2026-11-23T12:00:00Z', args: {}, expansions: [],
    nodes: {},
  }
  await stores.runs.create(mainRun, mainSnap)
  await stores.runs.create(subRun, subSnap)
  await stores.runs.create(leadRun, subSnap)
  await writeFile(join(stores.meshonalDir, `runs/${mainRun.runId}/engine.json`), JSON.stringify({
    nodes: [{ id: 'n-review', needs: [] }, { id: 'n-exec', needs: ['n-review'] }], requests: {},
  }))

  const server = await createServer({ projectDir: root, port: 0 })
  cleanups.push(() => server.close())

  // 1. 主流程固定为 main-qa，不被后跑的 sub-s12 劫持；运行按角色分层
  const detail = await (await fetch(`${server.url}/api/requirements/${req.id}`)).json()
  expect(detail.primaryWorkflowId).toBe('main-qa')
  expect(detail.primaryWorkflowTitle).toBe('全流程测试主线')
  expect(detail.primaryRunId).toBe(mainRun.runId)
  expect(detail.latestRunId).toBe(mainRun.runId)
  expect(detail.latestSubflowRunId).toBe(subRun.runId)
  expect(detail.stages.map((s: { id: string }) => s.id)).toEqual(['review', 'exec'])
  const byRunId = new Map(detail.runs.map((r: { runId: string; role: string }) => [r.runId, r.role]))
  expect(byRunId.get(mainRun.runId)).toBe('primary')
  expect(byRunId.get(subRun.runId)).toBe('subflow')
  expect(byRunId.get(leadRun.runId)).toBe('btw')

  // 2. 标记 test-plan/plan.md v1 为最终版
  const markRes = await fetch(`${server.url}/api/requirements/${req.id}/artifact/final?path=test-plan%2Fplan.md`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, reason: '定稿 v1' }),
  })
  expect(markRes.status).toBe(200)
  const marked = await markRes.json()
  expect(marked.record.final).toMatchObject({ version: 1, slot: 'test-plan' })

  // 3. 已锁定最终版 v1 时，修改文档保存草稿 v2 不会让下游节点过期
  const editRes = await fetch(`${server.url}/api/requirements/${req.id}/artifact?path=test-plan%2Fplan.md`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '# 测试方案 v2 草稿', reason: '草稿修改' }),
  })
  expect(editRes.status).toBe(200)
  const edited = await editRes.json()
  expect(edited.version).toBe(2)
  expect(edited.staleNodes).toEqual([])

  // 4. 将 v2 提升为新最终版时，读过 v1 的下游节点精确标为 stale
  const promoteRes = await fetch(`${server.url}/api/requirements/${req.id}/artifact/final?path=test-plan%2Fplan.md`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 2, reason: '定稿 v2' }),
  })
  expect(promoteRes.status).toBe(200)
  const promoted = await promoteRes.json()
  expect(promoted.record.final.version).toBe(2)
  expect(promoted.staleNodes).toEqual([{ runId: mainRun.runId, nodeId: 'n-exec' }])

  // 5. 同槽位另一文档标记为最终版，自动取消原文档最终版
  const switchRes = await fetch(`${server.url}/api/requirements/${req.id}/artifact/final?path=test-plan%2Falt-plan.md`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, reason: '改用备选方案定稿' }),
  })
  expect(switchRes.status).toBe(200)
  const switched = await switchRes.json()
  expect(switched.demoted).toEqual([{ path: 'test-plan/plan.md', previousVersion: 2 }])
})
