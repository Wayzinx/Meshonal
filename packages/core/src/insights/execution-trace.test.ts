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

it('循环节点里等人和中断的时间不算执行；时间线与轨迹同一口径', () => {
  const at = (seconds: number) => new Date(Date.parse('2026-11-18T00:00:00.000Z') + seconds * 1000).toISOString()
  const flow = { id: 'loop-flow', title: '', version: '1', stages: [], edges: [], nodes: [
    { id: 'fix', kind: 'loop', title: '修复循环', needs: [], maxIterations: 3, body: [
      { id: 'repair', kind: 'agent', title: '修复', role: 'dev', needs: [] },
      { id: 'confirm', kind: 'human', title: '确认', needs: ['repair'] },
    ] },
  ] } as unknown as WorkflowSnapshot
  const state = { runId: 'run-loop', requirementId: 'REQ-1', workflowId: 'loop-flow', workflowVersion: '1', status: 'succeeded', startedAt: at(0), endedAt: at(7300), args: {}, expansions: [],
    nodes: Object.fromEntries(['fix', 'fix/repair', 'fix/confirm'].map((id) => [id, { id, status: 'succeeded', attempts: 1, outputs: [] }])) } as unknown as RunState
  let seq = 0
  const event = (seconds: number, type: string, nodeId: string, data: unknown) =>
    ({ runId: 'run-loop', seq: ++seq, ts: at(seconds), type, nodeId, data, actor: { type: 'system', id: 'engine' }, prevHash: '', hash: '' }) as unknown as EventEnvelope
  const events = [
    event(0, 'node.started', 'fix', { attempt: 1 }),
    event(0, 'node.started', 'fix/repair', { attempt: 1 }),
    event(30, 'log', 'fix/repair', { level: 'info', message: '进程在这之后没了' }),
    event(3600, 'node.started', 'fix/repair', { attempt: 2 }),
    event(3660, 'node.finished', 'fix/repair', { status: 'succeeded', outputs: [] }),
    event(3660, 'node.started', 'fix/confirm', { attempt: 1 }),
    event(3660, 'human.requested', 'fix/confirm', { requestId: 'r', ask: '确认', form: 'approve' }),
    event(7260, 'human.answered', 'fix/confirm', { requestId: 'r', decision: 'approve' }),
    event(7260, 'node.finished', 'fix/confirm', { status: 'succeeded', outputs: [] }),
    event(7300, 'node.finished', 'fix', { status: 'succeeded', outputs: [] }),
  ]
  const trace = buildExecutionTrace(state, events, flow)
  const timeline = runTimeline(state, events, flow)
  expect(trace.activeMs).toBe(90_000)
  expect(timeline.activeMs).toBe(90_000)
  expect(trace.waitMs).toBe(3_600_000)
  expect(trace.nodes.find((node) => node.nodeId === 'fix')!.activeMs).toBe(90_000)
})

const flow: WorkflowSnapshot = { id: 'w', title: 'w', version: '1', stages: [], nodes: [{ id: 'dev', title: '编码', kind: 'agent', role: 'dev', needs: [] }] }
const running = (extra: Partial<RunState['nodes'][string]> = {}): RunState => ({ runId: 'run-trace-1', requirementId: 'REQ-1', workflowId: 'w', workflowVersion: '1', status: 'running',
  startedAt: '2026-11-18T03:00:00.000Z', args: {}, expansions: [], nodes: { dev: { id: 'dev', status: 'running', attempts: 1, startedAt: '2026-11-18T03:00:00.000Z', outputs: [], ...extra } } })
const started = (id: string, harness: string, fallbackIndex: number, repair?: number) => ({ id, nodeId: 'dev', attempt: 1, role: 'producer', agentRole: 'dev', fallbackIndex, recipeKey: 'k', harness, model: {}, effort: {}, skills: [], at: '2026-11-18T03:00:00.000Z', ...(repair ? { repair } : {}) })
const now = Date.parse('2026-11-18T03:20:00.000Z')

it('等名额、等恢复不算执行时长；还在等时写进卡点，空窗说明是在等派活', () => {
  const waiting = { kind: 'recovery' as const, reason: '额度用完或被限流', since: '2026-11-18T03:01:00.000Z' }
  const events = [ev(1, 0, 'node.started', { attempt: 1 }, 'dev'), ev(2, 60, 'dispatch.waiting', waiting, 'dev')]
  const stuck = buildExecutionTrace(running({ waiting }), events, flow, [], now)
  expect(stuck.nodes[0]).toMatchObject({ activeMs: 60_000, waitMs: 0 })
  expect(stuck.primaryBottleneck).toMatchObject({ kind: 'dispatch_wait', severity: 'warn', summary: '等恢复：额度用完或被限流（已等 19m）' })
  expect(stuck.idleGaps).toEqual([expect.objectContaining({ reason: 'dispatch_wait', nodeId: 'dev', durationMs: 19 * 60_000 })])
  events.push(ev(3, 660, 'dispatch.decided', { position: 0, strategy: 'auto', candidates: [{ harness: 'codex', position: 0 }] }, 'dev'))
  expect(buildExecutionTrace(running(), events, flow, [], now).nodes[0]).toMatchObject({ activeMs: 60_000 + 9 * 60_000, bottlenecks: [] })
})

it('按分数选了备用不算故障切换；主选用不了才算，修正追问不重复计数', () => {
  const pick = (excluded?: string) => ({ position: 1, strategy: 'auto', candidates: [{ harness: 'codex', position: 1 }, { harness: 'trae', position: 0, ...(excluded ? { excluded } : {}) }] })
  const trace = (excluded?: string) => buildExecutionTrace(running(), [ev(1, 0, 'node.started', { attempt: 1 }, 'dev'), ev(2, 1, 'dispatch.decided', pick(excluded), 'dev'),
    ev(3, 2, 'invocation.started', started('i1', 'codex', 1), 'dev'), ev(4, 3, 'invocation.started', started('i2', 'codex', 1, 1), 'dev')], flow, [], now).nodes[0]!
  expect(trace().fallbackCount).toBe(0)
  expect(trace().attempts[0]!.invocations[0]).toMatchObject({ dispatch: pick(), signals: [] })
  expect(trace('冷却中').fallbackCount).toBe(1)
})

it('时间线把等派活画成排队段', () => {
  const events = [ev(1, 0, 'node.started', { attempt: 1 }, 'dev'), ev(2, 60, 'dispatch.waiting', { kind: 'slot', reason: '名额已满', since: '2026-11-18T03:01:00.000Z' }, 'dev'),
    ev(3, 660, 'dispatch.decided', { position: 0, strategy: 'auto', candidates: [{ harness: 'codex', position: 0 }] }, 'dev')]
  const { lanes, activeMs, idleGaps } = runTimeline(running(), events, flow, now)
  expect(lanes[0]!.segments.map(({ kind }) => kind)).toEqual(['run', 'queue', 'run'])
  expect(activeMs).toBe(600_000)
  expect(idleGaps).toEqual([expect.objectContaining({ reason: 'dispatch_wait' })])
})
