import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import { setArtifactFinal, withdrawArtifact } from '../store/fs-workspace.js'
import { collectOutputs, resolveInputs } from '../engine/artifacts.js'
import { updateRequirement } from '../engine/requirement.js'
import { classifyRunRole, resolvePrimaryLifecycleStatus, resolvePrimaryWorkflow } from './primary-workflow.js'
import { initializeGoal, readGoalView } from '../goals/service.js'
import type { Actor, NodeDef, NodeState, RunState, WorkflowSnapshot } from '../types.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })

const human: Actor = { type: 'human', id: 'owner' }
const system: Actor = { type: 'system', id: 'engine' }
const noopEmit = async () => {}

describe('primary workflow lifecycle & classification', () => {
  it('子流程与 BTW 会话不顶掉主流程；主流程结束即代表需求结束', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-primary-wf-'))
    roots.push(root)
    const stores = await initProject(root)
    const req = await stores.workspaces.createRequirement({ id: 'REQ-TEST', title: '测试主流程' })
    await initializeGoal(stores, req, { primaryWorkflow: 'main-test', primaryConfirmed: true, actor: human })

    const mainSnap: WorkflowSnapshot = {
      id: 'main-test', title: '测试全流程', version: '1.0.0',
      stages: [{ id: 'cases', title: '用例评审' }, { id: 'release', title: '准出报告' }],
      nodes: [
        { id: 'review', kind: 'script', title: '用例评审', stage: 'cases', needs: [] },
        { id: 'report', kind: 'script', title: '准出报告', stage: 'release', needs: ['review'] },
      ],
    }
    const subSnap: WorkflowSnapshot = {
      id: 'sub-s12', title: 'S12 参数校验', version: '0.1.0',
      stages: [{ id: 'qa', title: 'S12 参数校验' }],
      nodes: [{ id: 's12', kind: 'script', title: '执行 S12', stage: 'qa', needs: [] }],
    }

    const mainRun: RunState = {
      runId: 'run-20261123-100000-aaaa', workflowId: 'main-test', workflowVersion: '1.0.0',
      requirementId: req.id, status: 'failed', startedAt: '2026-11-23T10:00:00Z', args: {}, expansions: [],
      nodes: {
        review: { id: 'review', status: 'succeeded', attempts: 1, outputs: [] },
        report: { id: 'report', status: 'failed', attempts: 1, outputs: [] },
      },
    }
    const subRun: RunState = {
      runId: 'run-20261123-110000-bbbb', workflowId: 'sub-s12', workflowVersion: '0.1.0',
      requirementId: req.id, status: 'succeeded', startedAt: '2026-11-23T11:00:00Z', args: {}, expansions: [],
      nodes: { s12: { id: 's12', status: 'succeeded', attempts: 1, outputs: [] } },
    }
    const btwLead: RunState = {
      runId: 'run-20261123-120000-cccc', workflowId: 'lead', workflowVersion: '1', kind: 'task',
      requirementId: req.id, status: 'succeeded', startedAt: '2026-11-23T12:00:00Z', args: {}, expansions: [], nodes: {},
    }
    await stores.runs.create(mainRun, mainSnap)
    await stores.runs.create(subRun, subSnap)
    await stores.runs.create(btwLead, subSnap)

    const resolved = resolvePrimaryWorkflow(req, [mainRun, subRun, btwLead], 'main-test')
    expect(resolved.primaryWorkflowId).toBe('main-test')
    expect(resolved.primaryRun?.runId).toBe(mainRun.runId)
    expect(resolved.latestSubflowRun?.runId).toBe(subRun.runId)
    expect(classifyRunRole(mainRun, resolved.primaryWorkflowId, resolved.primaryRun?.runId)).toBe('primary')
    expect(classifyRunRole(subRun, resolved.primaryWorkflowId, resolved.primaryRun?.runId)).toBe('subflow')
    expect(classifyRunRole(btwLead, resolved.primaryWorkflowId, resolved.primaryRun?.runId)).toBe('btw')

    // 子流程结束不能覆盖需求的阶段与状态
    await updateRequirement(stores, mainRun, mainSnap)
    const afterMain = (await stores.workspaces.getRequirement(req.id))!
    expect(afterMain.stage).toBe('release')
    await updateRequirement(stores, subRun, subSnap)
    expect((await stores.workspaces.getRequirement(req.id))!.stage).toBe('release')

    // 主流程在当前目标之后正常完成后，需求直接进入 delivered
    const finishedAt = new Date(Date.now() + 1000).toISOString()
    const finishedMain: RunState = {
      ...mainRun, status: 'succeeded', endedAt: finishedAt,
      nodes: {
        review: { id: 'review', status: 'succeeded', attempts: 1, outputs: [] },
        report: { id: 'report', status: 'succeeded', attempts: 2, outputs: [] },
      },
    }
    await stores.runs.save(finishedMain)
    await updateRequirement(stores, finishedMain, mainSnap)
    const goal = await readGoalView(stores, (await stores.workspaces.getRequirement(req.id))!)
    expect(resolvePrimaryLifecycleStatus('active', 'delivered', goal, finishedMain)).toBe('delivered')
    expect((await stores.workspaces.getRequirement(req.id))!.status).toBe('delivered')
    // 早于目标更新时间之前的历史成功运行不覆盖新目标
    expect(resolvePrimaryLifecycleStatus('active', 'delivered', goal, { startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:05:00Z' })).toBe('active')
  })
})

describe('final artifact tag & downstream context resolution', () => {
  it('同槽位仅保留唯一最终版；锁定最终版后下游忽略草稿版本与同槽位未定稿文档', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-final-art-'))
    roots.push(root)
    const stores = await initProject(root)
    const req = await stores.workspaces.createRequirement({ id: 'REQ-DOC', title: '最终版文档测试' })
    const wsDir = stores.workspaces.dir(req.id)

    await stores.workspaces.writeArtifact({ ref: { workspace: req.id, path: 'test-plan/plan-a.md' }, content: 'plan A v1', kind: 'test-plan', author: human, reason: '初稿' })
    await stores.workspaces.writeArtifact({ ref: { workspace: req.id, path: 'test-plan/plan-b.md' }, content: 'plan B v1', kind: 'test-plan', author: human, reason: '另一份方案' })

    // 标 plan-a.md v1 为最终版
    const first = await setArtifactFinal(stores, { workspace: req.id, path: 'test-plan/plan-a.md', version: 1, actor: human, reason: '评审通过' })
    expect(first.record.final?.version).toBe(1)
    expect(first.record.tags).toContain('final')
    expect(first.demoted).toEqual([])

    // 之后在磁盘修改 plan-a.md 生成 v2 草稿（未重新定稿）
    await stores.workspaces.writeArtifact({ ref: { workspace: req.id, path: 'test-plan/plan-a.md' }, content: 'plan A v2 draft', kind: 'test-plan', author: human, reason: '未定稿草稿' })

    const runState: RunState = {
      runId: 'run-20261123-130000-dddd', workflowId: 'main', workflowVersion: '1', requirementId: req.id,
      status: 'running', startedAt: '2026-11-23T13:00:00Z', args: {}, expansions: [], nodes: {},
    }

    // 1. 直接引用路径：下游仍锁定最终版 v1，不吃未定稿草稿 v2
    const exactNode: NodeDef = { id: 'n1', kind: 'script', title: '消费最终版', run: async () => {}, inputs: [{ path: 'test-plan/plan-a.md' }] }
    const exactRefs = await resolveInputs(stores, runState, exactNode, noopEmit)
    expect(exactRefs).toEqual([{ workspace: req.id, path: 'test-plan/plan-a.md', version: 1 }])

    // 2. glob 匹配 test-plan/*.md：自动只消费已定稿的 plan-a.md@v1，过滤掉同槽位未定稿草稿 plan-b.md
    const globNode: NodeDef = { id: 'n2', kind: 'script', title: '按 glob 消费', run: async () => {}, inputs: [{ path: 'test-plan/*.md' }] }
    const globRefs = await resolveInputs(stores, runState, globNode, noopEmit)
    expect(globRefs).toEqual([{ workspace: req.id, path: 'test-plan/plan-a.md', version: 1 }])

    // 3. 按槽位 + final 标签消费
    const slotNode: NodeDef = { id: 'n3', kind: 'script', title: '按槽位消费', run: async () => {}, inputs: [{ path: '*', slot: 'test-plan', tag: 'final' }] }
    const slotRefs = await resolveInputs(stores, runState, slotNode, noopEmit)
    expect(slotRefs).toEqual([{ workspace: req.id, path: 'test-plan/plan-a.md', version: 1 }])

    // 4. 将 plan-b.md v1 设为同槽位新最终版，plan-a.md 自动降级
    const switched = await setArtifactFinal(stores, { workspace: req.id, path: 'test-plan/plan-b.md', version: 1, actor: human, reason: '切换最终版' })
    expect(switched.demoted).toEqual([{ path: 'test-plan/plan-a.md', previousVersion: 1 }])
    const listAfterSwitch = await stores.workspaces.listArtifacts(req.id)
    expect(listAfterSwitch.find((a) => a.path === 'test-plan/plan-a.md')?.final).toBeUndefined()
    expect(listAfterSwitch.find((a) => a.path === 'test-plan/plan-b.md')?.final?.version).toBe(1)

    // 5. output.finalize 自动定稿
    await writeFile(join(wsDir, 'reports-final.md'), '# 准出报告\n通过\n')
    const outNode: NodeDef = {
      id: 'out', kind: 'script', title: '产出准出报告', run: async () => {},
      outputs: [{ path: 'reports-final.md', kind: 'report', finalize: true }],
    }
    const ns: NodeState = { id: 'out', status: 'running', attempts: 1, outputs: [] }
    await collectOutputs(stores, runState, outNode, ns, system, noopEmit)
    const reportRec = (await stores.workspaces.listArtifacts(req.id)).find((a) => a.path === 'reports-final.md')
    expect(reportRec?.final).toMatchObject({ version: 1, slot: 'report' })

    // 6. 撤回产物时自动清理 final 标记
    await withdrawArtifact(stores, { ref: { workspace: req.id, path: 'reports-final.md' }, author: human, reason: '撤回' })
    const allRecs = await stores.workspaces.listArtifacts(req.id)
    expect(allRecs.find((a) => a.path === 'reports-final.md')).toBeUndefined()
  })
})
