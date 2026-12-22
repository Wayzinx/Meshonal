import { describe, expect, it } from 'vitest'
import type { NodeState, RunState, WorkflowSnapshot } from '../types.js'
import { currentNode, stuckNode } from './current-node.js'
import { buildRunGraph } from './graph.js'

const snapshot: WorkflowSnapshot = { id: 'flow', title: '交付', version: '1', stages: [], nodes: [
  { id: 'fix', kind: 'loop', title: '修复循环', needs: [], body: [{ id: 'dev', kind: 'agent', title: '编码', needs: [] }, { id: 'qa', kind: 'agent', title: '复测', needs: ['dev'] }] },
  { id: 'release', kind: 'human', title: '准出', needs: ['fix'] },
] }
const node = (id: string, status: NodeState['status'], error?: string): NodeState => ({ id, status, attempts: 1, outputs: [], ...(error ? { error } : {}) })
const run = (status: RunState['status'], ...nodes: NodeState[]): RunState => ({ runId: 'run-1', workflowId: 'flow', workflowVersion: '1', requirementId: 'REQ-1', status, startedAt: '2026-12-20T08:00:00Z', args: {}, expansions: [], nodes: Object.fromEntries(nodes.map((item) => [item.id, item])) })
const stuck = (state: RunState, flow: Parameters<typeof stuckNode>[2]) => stuckNode(state, buildRunGraph(snapshot, state), flow)

describe('流程停在哪', () => {
  it('取真正出错的最里层节点，不取包着它的循环，也不取被它拖住的下游', () => {
    const state = run('failed', node('fix', 'failed', '循环失败'), node('fix/dev', 'succeeded'), node('fix/qa', 'failed', '\n用例 3 失败\n处理建议：看日志'), node('release', 'blocked'))
    expect(stuck(state, 'blocked')).toEqual({ runId: 'run-1', nodeId: 'fix/qa', title: '复测', reason: '用例 3 失败' })
  })
  it('没有节点出错也给出是哪次运行；过长的报错截断', () => {
    expect(stuck(run('failed'), 'blocked')).toEqual({ runId: 'run-1' })
    expect(stuck(run('failed', node('release', 'failed', '错'.repeat(500))), 'blocked')?.reason).toHaveLength(161)
  })
  it('中断时指向当时正在跑的节点；人取消的不算卡住', () => {
    const state = run('running', node('fix', 'running'), node('fix/dev', 'running'))
    expect(stuck(state, 'interrupted')).toMatchObject({ nodeId: 'fix/dev', reason: '执行它的进程已经退出' })
    expect(currentNode(state, buildRunGraph(snapshot, state))).toMatchObject({ nodeId: 'fix/dev' })
    expect(stuck(run('cancelled', node('release', 'cancelled')), 'blocked')).toBeUndefined()
    expect(stuck(state, 'running')).toBeUndefined()
  })
  it('有节点真在干活时先说它；只剩排队的才说在等什么', () => {
    const waiting = { kind: 'slot' as const, reason: '名额已满', since: '2026-12-20T08:00:00Z' }
    const queued = { ...node('fix/dev', 'running'), waiting }
    const both = run('running', node('fix', 'running'), queued, node('fix/qa', 'running'))
    expect(currentNode(both, buildRunGraph(snapshot, both))).toEqual({ runId: 'run-1', nodeId: 'fix/qa', title: '复测', status: 'running' })
    const alone = run('running', node('fix', 'running'), queued)
    expect(currentNode(alone, buildRunGraph(snapshot, alone))).toMatchObject({ nodeId: 'fix/dev', waiting })
  })
})
