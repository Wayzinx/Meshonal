import { describe, expect, it } from 'vitest'
import type { EventEnvelope, RunState, WorkflowSnapshot } from '../types.js'
import { buildExecutionTrace } from './execution-trace.js'
import { normalizeHarnessMessage } from './harness-message.js'
import { projectTraceForAI } from './ai-trace.js'

describe('normalizeHarnessMessage', () => {
  it('解析 ACP thought / usage_update / plan 与 Codex 协议噪音', () => {
    expect(normalizeHarnessMessage('system', '[ACP thought] {"type":"text","text":"Need to inspect auth flow"}', 'agent'))
      .toEqual({ kind: 'thought', text: 'Need to inspect auth flow' })
    expect(normalizeHarnessMessage('system', '[ACP usage_update] {"sessionUpdate":"usage_update","used":350483,"size":1048576}', 'agent'))
      .toEqual({ kind: 'context_usage', used: 350483, size: 1048576 })
    expect(normalizeHarnessMessage('system', '[ACP plan] {"entries":[{"content":"核对接口","status":"in_progress"}]}', 'agent'))
      .toEqual({ kind: 'plan', summary: '计划 1 步', items: [{ title: '核对接口', status: 'in_progress' }] })
    expect(normalizeHarnessMessage('system', '{"type":"turn.started"}', 'agent').kind).toBe('noise')
    expect(normalizeHarnessMessage('system', '{"id":"item_0","type":"error","message":"Codex is ignoring 3 unrecognized configuration settings."}', 'agent').kind).toBe('noise')
    expect(normalizeHarnessMessage('user', '改用 v2', 'human')).toEqual({ kind: 'human', text: '改用 v2' })
    expect(normalizeHarnessMessage('assistant', '已完成修复', 'agent')).toEqual({ kind: 'reply', text: '已完成修复' })
  })
})

describe('projectTraceForAI 与 buildExecutionTrace 协同', () => {
  it('提取 ACP 上下文峰值、剥离协议噪音并输出有界 AI 诊断投影', () => {
    const state: RunState = {
      runId: 'run-ai-1',
      requirementId: 'req-1',
      workflowId: 'wf-1',
      status: 'failed',
      startedAt: '2026-12-05T10:00:00.000Z',
      endedAt: '2026-12-05T10:02:00.000Z',
      nodes: {
        retest: { id: 'retest', status: 'failed', attempts: 1, startedAt: '2026-12-05T10:00:01.000Z', endedAt: '2026-12-05T10:02:00.000Z', outputs: [], error: 'auth failed' },
      },
      expansions: [],
    }
    const snap: WorkflowSnapshot = {
      id: 'wf-1',
      title: '回归测试',
      version: '1',
      stages: [],
      nodes: [{ id: 'retest', kind: 'agent', title: '复测', role: 'qa', needs: [] }],
    }
    const mk = (seq: number, ts: string, type: EventEnvelope['type'], actor: EventEnvelope['actor'], data: unknown): EventEnvelope => ({
      runId: 'run-ai-1', seq, ts, type, nodeId: 'retest', actor, data: data as EventEnvelope['data'], prevHash: '', hash: '',
    })
    const events: EventEnvelope[] = [
      mk(1, '2026-12-05T10:00:01.000Z', 'node.started', { type: 'system', id: 'engine' }, { attempt: 1 }),
      mk(2, '2026-12-05T10:00:02.000Z', 'invocation.started', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { id: 'inv-1', nodeId: 'retest', attempt: 1, role: 'producer', agentRole: 'qa', fallbackIndex: 0, harness: 'antigravity', model: {}, effort: {}, skills: [], at: '2026-12-05T10:00:02.000Z' }),
      mk(3, '2026-12-05T10:00:03.000Z', 'harness.message', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { role: 'system', text: '[ACP usage_update] {"sessionUpdate":"usage_update","used":360000,"size":1048576}' }),
      mk(4, '2026-12-05T10:00:04.000Z', 'harness.message', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { role: 'system', text: '[ACP thought] {"type":"text","text":"鉴权失败源于旧 token"}' }),
      mk(5, '2026-12-05T10:00:05.000Z', 'harness.message', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { role: 'system', text: '{"type":"turn.started"}' }),
      mk(6, '2026-12-05T10:00:06.000Z', 'harness.tool_call', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { tool: 'exec', input: '{"CommandLine":"pytest"}', callId: 'c1', phase: 'start' }),
      mk(7, '2026-12-05T10:00:10.000Z', 'harness.tool_call', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { tool: 'exec', input: '{"CommandLine":"pytest"}', output: '401 Unauthorized\n  token expired', ok: false, callId: 'c1', phase: 'end', durationMs: 4000 }),
      mk(8, '2026-12-05T10:00:11.000Z', 'harness.message', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { role: 'assistant', text: '{\n  "status": "failed",\n  "reason": "expired"\n}' }),
      mk(9, '2026-12-05T10:00:12.000Z', 'invocation.finished', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { id: 'inv-1', outcome: 'error', error: 'auth failed', durationMs: 10000 }),
    ]

    const trace = buildExecutionTrace(state, events, snap)
    const inv = trace.nodes[0]!.attempts[0]!.invocations[0]!
    expect(inv.contextPeak).toBe(360000)
    expect(inv.contextWindow).toBe(1048576)
    expect(inv.messages).toHaveLength(2)
    expect(inv.messages[0]).toMatchObject({ kind: 'thought', text: '鉴权失败源于旧 token' })

    const ai = projectTraceForAI(trace, { nodeId: 'retest' })
    expect(ai.schema).toBe('meshonal.ai-trace.v1')
    expect(ai.focusNodeId).toBe('retest')
    expect(ai.nodes[0]!.attempts[0]!.toolSummary.exec).toEqual({ total: 1, ok: 0, failed: 1, unknown: 0 })
    expect(ai.nodes[0]!.attempts[0]!.failedOrAnomalousTools[0]).toMatchObject({ seq: 7, tool: 'exec', status: 'failed' })
    expect(ai.nodes[0]!.attempts[0]!.lastThought).toBe('鉴权失败源于旧 token')
    expect(ai.markdown).toContain('Run Trace')
    expect(ai.markdown).toContain('401 Unauthorized token expired')
    expect(ai.markdown).toContain('结论: { "status": "failed", "reason": "expired" }')
    // 列表项内不应包含拆断缩进的裸换行
    for (const line of ai.markdown.split('\n')) {
      if (line.includes('结论:') || line.includes('异常工具')) expect(line.startsWith('    - ')).toBe(true)
    }
    expect(ai.estimatedTokens).toBeGreaterThan(0)

    // 指定聚焦单节点时放宽助手结论截断上限，全局概览保持紧凑
    const longReply = `${'详细清单A：'.repeat(120)}末尾关键缺陷7400440083`
    const longEvents = [...events.slice(0, 7), mk(8, '2026-12-05T10:00:11.000Z', 'harness.message', { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' }, { role: 'assistant', text: longReply }), events[8]!]
    const longTrace = buildExecutionTrace(state, longEvents, snap)
    const focused = projectTraceForAI(longTrace, { nodeId: 'retest' })
    const overview = projectTraceForAI(longTrace)
    expect(focused.nodes[0]!.attempts[0]!.assistantConclusion).toContain('末尾关键缺陷7400440083')
    expect(overview.nodes[0]!.attempts[0]!.assistantConclusion!.length).toBeLessThanOrEqual(360)
  })
})
