import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acceptGoal, readGoalView, reopenGoal, updateGoal } from '../goals/service.js'
import type { ProjectStores } from '../interfaces.js'
import { initProject } from '../store/project.js'
import type { Actor, Requirement, RunState, WorkflowSnapshot } from '../types.js'
import { requirementLifecycle } from './lifecycle.js'
import { requirementPhase } from './outcome.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const human: Actor = { type: 'human', id: 'alice' }
const snapshot: WorkflowSnapshot = { id: 'flow', title: '标准交付', version: '1', stages: [{ id: 'build', title: '研发' }, { id: 'release', title: '准出' }], nodes: [
  { id: 'dev', kind: 'agent', title: '编码', needs: [], stage: 'build' },
  { id: 'accept', kind: 'human', title: '人工准出', ask: '是否准出？', needs: ['dev'], stage: 'release' },
] }
const WITH_CRITERIA = '支持按月导出\n\n- [ ] 选中月份能导出\n- [ ] 空月份给出提示'

async function setup(description = '支持按月导出') {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-lifecycle-'))
  roots.push(root)
  const stores = await initProject(root)
  const { id } = await stores.workspaces.createRequirement({ title: '月度导出' })
  await stores.workspaces.updateRequirement(id, { description })
  const read = async () => (await stores.workspaces.getRequirement(id))!
  return { stores, id, read, lifecycle: async () => requirementLifecycle(stores, await read()) }
}

async function run(stores: ProjectStores, id: string, runId: string, status: RunState['status'] = 'succeeded', decision: 'approve' | 'reject' = 'approve'): Promise<RunState> {
  const state: RunState = { runId, requirementId: id, workflowId: 'flow', workflowVersion: '1', status, args: {}, expansions: [],
    startedAt: new Date().toISOString(), ...(status === 'running' ? {} : { endedAt: new Date(Date.now() + 1000).toISOString() }),
    nodes: {
      dev: { id: 'dev', status: status === 'running' ? 'running' : 'succeeded', attempts: 1, outputs: [] },
      accept: { id: 'accept', status: status === 'running' ? 'pending' : decision === 'approve' ? 'succeeded' : 'failed', attempts: 1, outputs: [], result: status === 'running' ? undefined : { decision } },
    } }
  await stores.runs.create(state, snapshot)
  return state
}

const decide = (stores: ProjectStores, id: string, runId: string, content: Record<string, unknown>, path = 'reports/release-decision.json') =>
  stores.workspaces.writeArtifact({ ref: { workspace: id, path }, kind: 'verdict', content: JSON.stringify(content), author: { type: 'agent', role: 'release', harness: 'mock' }, producedBy: { runId, nodeId: 'dev' } })
const phase = (value: { status: Requirement['status']; outcome: Awaited<ReturnType<typeof requirementLifecycle>>['outcome'] }) => requirementPhase(value)

describe('需求状态：流程、验收、准出三个结论', () => {
  it('写了验收标准：流程跑完并且有人签字，也要等验收才算交付', async () => {
    const f = await setup(WITH_CRITERIA)
    await run(f.stores, f.id, 'run-1')
    const state = await f.lifecycle()
    expect(state).toMatchObject({ status: 'active', stage: 'release', outcome: { flow: 'finished', acceptance: { status: 'pending', met: 0, total: 2 }, release: { verdict: 'pass', source: 'signoff', label: '人工准出：同意' } } })
    expect(phase(state)).toBe('review')
  })

  it('没写验收标准：最终阶段的人工签字代替验收；没有人签过字就停在待验收', async () => {
    const signed = await setup()
    await run(signed.stores, signed.id, 'run-1')
    expect(await signed.lifecycle()).toMatchObject({ status: 'delivered', outcome: { acceptance: { status: 'none' } } })

    const unsigned = await setup()
    const state = await run(unsigned.stores, unsigned.id, 'run-1')
    const noHuman = { ...snapshot, nodes: snapshot.nodes.map((node) => node.id === 'accept' ? { ...node, kind: 'script' as const } : node) }
    expect(await requirementLifecycle(unsigned.stores, await unsigned.read(), { live: { run: state, snapshot: noHuman } })).toMatchObject({ status: 'active', outcome: { flow: 'finished' } })
  })

  it('准出文件写着「不准出」时，人在流程里点了同意也不算交付，结论带原因和阻塞项', async () => {
    const f = await setup()
    const { runId } = await run(f.stores, f.id, 'run-1')
    await decide(f.stores, f.id, runId, { decision: '不准出', reason: '功能层未通过', blockers: ['缺陷未复测', ''] })
    const state = await f.lifecycle()
    expect(state).toMatchObject({ status: 'active', outcome: { release: { verdict: 'blocked', label: '不准出', reason: '功能层未通过', blockers: ['缺陷未复测'], source: 'artifact', path: 'reports/release-decision.json', runId } } })
    expect(phase(state)).toBe('review')
  })

  it('研发测试循环的判决和上一次运行留下的准出文件都不算这次的结论', async () => {
    const f = await setup(WITH_CRITERIA)
    await decide(f.stores, f.id, 'run-0', { decision: '不准出' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const { runId } = await run(f.stores, f.id, 'run-1')
    await decide(f.stores, f.id, runId, { verdict: 'fail' }, 'reports/verdict.json')
    expect((await f.lifecycle()).outcome.release).toMatchObject({ source: 'signoff', verdict: 'pass' })
  })

  it('最终阶段有人拒绝：流程算阻塞，准出结论是不通过', async () => {
    const f = await setup()
    await run(f.stores, f.id, 'run-1', 'failed', 'reject')
    expect(await f.lifecycle()).toMatchObject({ status: 'blocked', outcome: { flow: 'blocked', release: { verdict: 'blocked', label: '人工准出：拒绝' } } })
  })

  it('没有进程在执行的运行是已中断；持有租约才是进行中', async () => {
    const f = await setup()
    await run(f.stores, f.id, 'run-1', 'running')
    expect((await f.lifecycle()).outcome.flow).toBe('interrupted')
    await writeFile(join(f.stores.meshonalDir, 'runs', 'run-1', 'lease.json'), JSON.stringify({ pid: process.pid, host: hostname() }))
    expect((await f.lifecycle()).outcome.flow).toBe('running')
  })

  it('没有目标文件的历史需求保持已交付；准出文件写着不准出的要翻案', async () => {
    const kept = await setup(WITH_CRITERIA)
    await run(kept.stores, kept.id, 'run-1')
    await kept.stores.workspaces.updateRequirement(kept.id, { status: 'delivered' })
    expect((await kept.lifecycle()).status).toBe('delivered')

    await decide(kept.stores, kept.id, 'run-1', { decision: '不准出' })
    expect((await kept.lifecycle()).status).toBe('active')
  })
})

describe('验收', () => {
  it('目标还没建立也能直接验收：没证据的项必须逐项担保并写原因', async () => {
    const f = await setup(WITH_CRITERIA)
    await run(f.stores, f.id, 'run-1')
    expect((await readGoalView(f.stores, await f.read())).draft?.map((item) => item.id)).toEqual(['AC-1', 'AC-2'])
    await expect(acceptGoal(f.stores, f.id, { expectedVersion: 0 }, human)).rejects.toThrow('AC-1、AC-2')
    await expect(acceptGoal(f.stores, f.id, { expectedVersion: 0, waive: ['AC-1', 'AC-2'] }, human)).rejects.toThrow('写明原因')
    await expect(acceptGoal(f.stores, f.id, { expectedVersion: 0, waive: ['AC-1'], note: '已现场看过' }, human)).rejects.toThrow('AC-2')
    await acceptGoal(f.stores, f.id, { expectedVersion: 0, waive: ['AC-1', 'AC-2'], note: '已现场看过' }, human)
    const state = await f.lifecycle()
    expect(state).toMatchObject({ status: 'delivered', outcome: { acceptance: { status: 'accepted', waived: 2, by: 'alice' } } })
    expect((await f.read()).status).toBe('delivered')

    await reopenGoal(f.stores, f.id, human)
    expect(await f.lifecycle()).toMatchObject({ status: 'active', outcome: { acceptance: { status: 'pending', met: 0, total: 2 } } })
  })

  it('没写验收标准的需求一次点头就能验收，不要求担保占位项', async () => {
    const f = await setup()
    await acceptGoal(f.stores, f.id, { expectedVersion: 0 }, human)
    expect(await f.lifecycle()).toMatchObject({ status: 'delivered', outcome: { acceptance: { status: 'accepted' } } })
    expect((await f.lifecycle()).outcome.acceptance.waived).toBeUndefined()
  })

  it('准出结论是不准出时，接受交付必须写明原因', async () => {
    const f = await setup()
    const { runId } = await run(f.stores, f.id, 'run-1')
    await decide(f.stores, f.id, runId, { decision: '不准出' })
    await expect(acceptGoal(f.stores, f.id, { expectedVersion: 0 }, human)).rejects.toThrow('不准出')
    await acceptGoal(f.stores, f.id, { expectedVersion: 0, note: '带已知问题先交付' }, human)
    expect(await f.lifecycle()).toMatchObject({ status: 'delivered', outcome: { release: { verdict: 'blocked' } } })
  })

  it('目标在运行结束后改过：旧运行上的签字不能替新目标交付', async () => {
    const f = await setup()
    const state = await run(f.stores, f.id, 'run-1')
    await f.stores.runs.save({ ...state, startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:05:00.000Z' })
    expect((await f.lifecycle()).status).toBe('delivered')
    await updateGoal(f.stores, f.id, { objective: '改成按周导出' }, human)
    expect((await f.lifecycle()).status).toBe('active')
  })
})
