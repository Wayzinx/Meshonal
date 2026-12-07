import { expect, it } from 'vitest'
import type { EventEnvelope, RunState, WorkflowSnapshot } from '../types.js'
import { buildAttentionTraceContext, buildExecutionTrace, groupBoundArtifacts } from './execution-trace.js'
import { runTimeline } from './timeline.js'

const sys = { type: 'system' as const, id: 'engine' }
const agentActor = (role: string, harness: string, invocationId?: string) => ({ type: 'agent' as const, role, harness, invocationId })

function ev(seq: number, offsetSec: number, type: EventEnvelope['type'], data: unknown, nodeId?: string, actor: EventEnvelope['actor'] = sys): EventEnvelope {
  return {
    seq,
    ts: new Date(Date.parse('2026-11-18T03:00:00.000Z') + offsetSec * 1000).toISOString(),
    runId: 'run-trace-1',
    nodeId,
    type,
    actor,
    data,
    prevHash: '0',
    hash: String(seq),
  } as EventEnvelope
}

const snapshot: WorkflowSnapshot = {
  id: 'selftest',
  title: '接口自测',
  version: '0.1.0',
  stages: [{ id: 'prepare', title: '准备' }, { id: 'execute', title: '执行' }],
  nodes: [
    { id: 'prepare', title: '技能准备', kind: 'agent', stage: 'prepare', role: 'qa', needs: [] },
    { id: 'confirm', title: '人工确认', kind: 'human', stage: 'prepare', form: 'approve', needs: ['prepare'] },
    { id: 'execute', title: '执行测试', kind: 'agent', stage: 'execute', role: 'qa', needs: ['confirm'] },
  ],
}

it('buildExecutionTrace 合并配对工具调用、分离 user prompt、识别 fallback 与长等待空窗及空转执行', () => {
  const state: RunState = {
    runId: 'run-trace-1',
    requirementId: 'REQ-1',
    workflowId: 'selftest',
    workflowVersion: '0.1.0',
    status: 'succeeded',
    startedAt: '2026-11-18T03:00:00.000Z',
    endedAt: '2026-11-18T13:05:00.000Z',
    args: {},
    expansions: [],
    nodes: {
      prepare: { id: 'prepare', status: 'succeeded', attempts: 1, startedAt: '2026-11-18T03:00:00.000Z', endedAt: '2026-11-18T03:02:00.000Z', outputs: [{ workspace: 'REQ-1', path: 'inputs/context.json', version: 1 }] },
      confirm: { id: 'confirm', status: 'succeeded', attempts: 1, startedAt: '2026-11-18T03:02:00.000Z', endedAt: '2026-11-18T13:02:00.000Z', outputs: [] },
      execute: { id: 'execute', status: 'succeeded', attempts: 1, startedAt: '2026-11-18T13:02:00.000Z', endedAt: '2026-11-18T13:05:00.000Z', summary: 'BLOCKED_NOT_EXECUTED: 执行0，范围未封口', outputs: [] },
    },
  }
  const events: EventEnvelope[] = [
    ev(1, 0, 'node.started', { attempt: 1 }, 'prepare'),
    ev(2, 1, 'invocation.started', { id: 'inv-1', nodeId: 'prepare', attempt: 1, role: 'producer', agentRole: 'qa', fallbackIndex: 0, recipeKey: 'k1', harness: 'claude-code', model: { requested: 'opus' }, effort: {}, skills: [], at: '2026-11-18T03:00:01.000Z' }, 'prepare', agentActor('qa', 'claude-code', 'inv-1')),
    ev(3, 2, 'invocation.finished', { id: 'inv-1', outcome: 'error', error: 'OAuth expired', durationMs: 1000 }, 'prepare', agentActor('qa', 'claude-code', 'inv-1')),
    ev(4, 3, 'invocation.started', { id: 'inv-2', nodeId: 'prepare', attempt: 1, role: 'producer', agentRole: 'qa', fallbackIndex: 1, recipeKey: 'k2', harness: 'codex', model: { reported: 'gpt-5' }, effort: {}, skills: [], at: '2026-11-18T03:00:03.000Z' }, 'prepare', agentActor('qa', 'codex', 'inv-2')),
    ev(5, 4, 'harness.message', { role: 'user', text: '超长系统 Prompt 含 170 个路径...' }, 'prepare', agentActor('qa', 'codex', 'inv-2')),
    ev(6, 5, 'harness.tool_call', { tool: 'bash', input: 'pytest --collect-only', phase: 'start', callId: 'c1' }, 'prepare', agentActor('qa', 'codex', 'inv-2')),
    ev(7, 25, 'harness.tool_call', { tool: 'bash', input: 'pytest --collect-only', output: '29 collected', ok: true, phase: 'end', callId: 'c1', durationMs: 20_000 }, 'prepare', agentActor('qa', 'codex', 'inv-2')),
    ev(8, 30, 'harness.message', { role: 'assistant', text: '完成技能与环境预检' }, 'prepare', agentActor('qa', 'codex', 'inv-2')),
    ev(9, 31, 'harness.usage', { inputTokens: 12000, outputTokens: 800 }, 'prepare', agentActor('qa', 'codex', 'inv-2')),
    ev(10, 120, 'invocation.finished', { id: 'inv-2', outcome: 'ok', durationMs: 117_000 }, 'prepare', agentActor('qa', 'codex', 'inv-2')),
    ev(11, 120, 'node.finished', { status: 'succeeded', outputs: [{ workspace: 'REQ-1', path: 'inputs/context.json', version: 1 }] }, 'prepare'),
    ev(12, 120, 'node.started', { attempt: 1 }, 'confirm'),
    ev(13, 120, 'human.requested', { requestId: 'run-trace-1:confirm', ask: '请确认范围', form: 'approve' }, 'confirm'),
    ev(14, 36120, 'human.answered', { requestId: 'run-trace-1:confirm', decision: 'approve' }, 'confirm', { type: 'human', id: 'owner' }),
    ev(15, 36120, 'node.finished', { status: 'succeeded', outputs: [] }, 'confirm'),
    ev(16, 36120, 'node.started', { attempt: 1 }, 'execute'),
    ev(17, 36300, 'node.finished', { status: 'succeeded', outputs: [] }, 'execute'),
  ]

  const trace = buildExecutionTrace(state, events, snapshot)
  const prep = trace.nodes.find((n) => n.nodeId === 'prepare')!
  expect(prep.fallbackCount).toBe(1)
  expect(prep.toolCallCount).toBe(1)
  expect(prep.longStepCount).toBe(1)
  const inv2 = prep.attempts[0]!.invocations[1]!
  expect(inv2.promptPreview).toContain('超长系统 Prompt')
  expect(inv2.messages).toHaveLength(1)
  expect(inv2.toolSpans).toHaveLength(1)
  expect(inv2.toolSpans[0]).toMatchObject({ tool: 'bash', ok: true, durationMs: 20_000, long: true })

  // 10h 人工等待被识别为可折叠空窗
  expect(trace.idleGaps).toHaveLength(1)
  expect(trace.idleGaps[0]).toMatchObject({ reason: 'human_wait', nodeId: 'confirm' })
  expect(trace.waitMs).toBe(36_000_000)
  expect(trace.activeMs).toBeLessThan(600_000)

  // execute 空转被标为 critical 瓶颈
  expect(trace.bottlenecks.some((b) => b.nodeId === 'execute' && b.kind === 'hollow_execution')).toBe(true)

  // Attention 上下文包含上游链与下一步
  const attCtx = buildAttentionTraceContext({
    requestId: 'run-trace-1:confirm', runId: 'run-trace-1', nodeId: 'confirm', requirementId: 'REQ-1',
    ask: '请确认范围', form: 'approve', createdAt: '2026-11-18T03:02:00.000Z',
    boundTo: Array.from({ length: 12 }, (_, i) => ({ workspace: 'REQ-1', path: i < 2 ? `reports/r${i}.md` : `inputs/f${i}.txt`, version: 1 })),
  }, trace)
  expect(attCtx.chain.map((s) => s.nodeId)).toEqual(['prepare', 'confirm'])
  expect(attCtx.nextNodes.map((s) => s.nodeId)).toEqual(['execute'])
  expect(attCtx.boundSummary?.total).toBe(12)
  expect(attCtx.boundSummary?.groups[0]?.dir).toBe('reports')

  // runTimeline 也输出压缩空窗和角色信息
  const timeline = runTimeline(state, events, snapshot)
  expect(timeline.idleGaps?.length).toBe(1)
  expect(timeline.lanes[0]?.invocations?.[1]?.agentRole).toBe('qa')
})

it('同名 callId 并发不串线；缺结束回执保留为证据不足，不导出成功', async () => {
  const { fromWorkflowTrace, exportOtelSpans } = await import('../eval/trace.js')
  const { gradeOutput } = await import('../eval/graders.js')
  const { traceEvidence } = await import('./trace-evidence.js')
  const state: RunState = { runId: 'run-trace-1', requirementId: 'req', workflowId: 'selftest', workflowVersion: '1', status: 'succeeded', startedAt: ev(1, 0, 'log', {}).ts,
    args: {}, expansions: [], nodes: { prepare: { id: 'prepare', attempts: 1, status: 'succeeded', outputs: [] } } }
  const start = (id: string) => ({ id, attempt: 1, role: 'producer', fallbackIndex: 0, harness: 'h', model: {}, skills: [] })
  const a = agentActor('qa', 'h', 'a'), b = agentActor('qa', 'h', 'b')
  const events = [ev(1, 0, 'invocation.started', start('a'), 'prepare', a), ev(2, 1, 'invocation.started', start('b'), 'prepare', b),
    ev(3, 2, 'harness.tool_call', { tool: 'read', input: 'v1', phase: 'start', callId: '1' }, 'prepare', a),
    ev(4, 3, 'harness.tool_call', { tool: 'test', input: 'v2', phase: 'start', callId: '1' }, 'prepare', b),
    ev(5, 4, 'harness.tool_call', { tool: 'test', input: 'v2', phase: 'end', callId: '1', ok: true }, 'prepare', b),
    ev(6, 5, 'invocation.finished', { id: 'a', outcome: 'cancelled' }, 'prepare', a),
    ev(7, 6, 'invocation.finished', { id: 'b', outcome: 'ok' }, 'prepare', b)]
  const t = buildExecutionTrace(state, events, snapshot)
  const [first, second] = t.nodes[0]!.attempts[0]!.invocations
  expect(first!.toolSpans[0]!.endedAt).toBeUndefined()
  expect(second!.toolSpans[0]).toMatchObject({ seqStart: 4, seqEnd: 5, ok: true })
  expect(traceEvidence(t).steps).toMatchObject([{ seq: 3, invocationId: 'a' }])
  expect(traceEvidence(t, 'prepare').steps.map(s => s.seq)).toEqual([3, 5])
  const trace = fromWorkflowTrace(t)
  expect(exportOtelSpans(trace).find(s => s.name === 'read')?.status.code).toBe('UNSET')
  const grade = await gradeOutput({ trace }, { trajectory: [{ kind: 'must_call_tools', tools: ['read'], requireOk: true }, { kind: 'max_tool_errors', max: 0 }] })
  expect(grade.layers.trajectory.insufficient).toBe(2)
  expect(grade.outcome).toBe('insufficient')
  expect(runTimeline(state, events, snapshot).lanes[0]!.segments.filter(s => s.kind === 'tool')).toMatchObject([{ tool: 'read', invocationId: 'a' }, { tool: 'test', invocationId: 'b', ok: true }])
})

it('groupBoundArtifacts 按优先级目录聚合大量产物', () => {
  const refs = [
    { workspace: 'REQ-1', path: 'inputs/skill/a.md', version: 1 },
    { workspace: 'REQ-1', path: 'inputs/skill/b.md', version: 1 },
    { workspace: 'REQ-1', path: 'reports/selftest.md', version: 1 },
    { workspace: 'REQ-1', path: 'test-plan/plan.md', version: 2 },
  ]
  const grouped = groupBoundArtifacts(refs)!
  expect(grouped.total).toBe(4)
  expect(grouped.groups.map((g) => g.dir)).toEqual(['reports', 'test-plan', 'inputs'])
})
