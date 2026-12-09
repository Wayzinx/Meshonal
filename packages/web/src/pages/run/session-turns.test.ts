import type { EventEnvelope } from '@meshonal/core'
import { describe, expect, it } from 'vitest'
import { toolAction } from '../../lib/actions'
import { buildSessionViewModel } from './session-turns'

describe('session-turns 与 Antigravity/Codex 工具解析', () => {
  it('按尝试分组、剔除协议噪音、提取上下文水位并聚合连续思考与工具步骤', () => {
    const ev = (seq: number, type: EventEnvelope['type'], data: unknown, actor: EventEnvelope['actor'] = { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-2' }): EventEnvelope => ({
      runId: 'r1',
      seq,
      ts: `2026-12-05T10:00:${String(seq).padStart(2, '0')}.000Z`,
      type,
      nodeId: 'n',
      actor,
      data: data as EventEnvelope['data'],
      prevHash: '',
      hash: '',
    })

    const events: EventEnvelope[] = [
      ev(1, 'node.started', { attempt: 1 }, { type: 'system', id: 'engine' }),
      ev(2, 'harness.message', { role: 'system', text: '{"type":"turn.started"}' }),
      ev(3, 'node.failed', { error: 'first try failed' }, { type: 'system', id: 'engine' }),
      ev(4, 'node.started', { attempt: 2 }, { type: 'system', id: 'engine' }),
      ev(5, 'harness.message', { role: 'user', text: '执行复测' }),
      ev(6, 'harness.message', { role: 'system', text: '[ACP usage_update] {"sessionUpdate":"usage_update","used":320000,"size":1048576}' }),
      ev(7, 'harness.message', { role: 'system', text: '[ACP thought] {"type":"text","text":"先检查提交记录"}' }),
      ev(8, 'harness.tool_call', { tool: 'read', input: '{"Path":"/repo/src/auth.ts"}', callId: 'c1', phase: 'start' }),
      ev(9, 'harness.tool_call', { tool: 'read', input: '{"Path":"/repo/src/auth.ts"}', output: 'ok', ok: true, callId: 'c1', phase: 'end', durationMs: 35 }),
      ev(10, 'harness.message', { role: 'assistant', text: '已定位到根因并完成复测。' }),
    ]

    const vm = buildSessionViewModel(events, false)
    expect(vm.attempts).toHaveLength(2)
    expect(vm.attempts[0]!.status).toBe('failed')
    expect(vm.contextUsage).toEqual({ used: 320000, size: 1048576, pct: 31 })

    const second = vm.attempts[1]!
    expect(second.items.map((i) => i.kind)).toEqual(['prompt', 'work', 'reply'])
    const work = second.items[1]!
    if (work.kind !== 'work') throw new Error('expected work')
    expect(work.steps).toHaveLength(2)
    expect(work.summary).toContain('思考 1 次')
    expect(work.summary).toContain('读取 1 次')
  })

  it('解析 Antigravity 大写 CommandLine / Path / toolSummary 与 Codex bash 包装', () => {
    expect(toolAction('read', '{"EndLine":300,"Path":"/Users/me/repo/src/client.py"}')).toMatchObject({
      verb: '读取',
      target: '…/src/client.py',
    })
    expect(toolAction('exec', '{"CommandLine":"bytedcli meego --help | tail -n 30"}')).toMatchObject({
      verb: '运行',
      target: 'bytedcli meego --help | tail -n 30',
    })
    expect(toolAction('exec', '{"CommandLine":".venv/bin/python - << \'PY\'\\nprint(1)\\nPY","toolSummary":"Check token split"}')).toMatchObject({
      verb: '运行',
      target: 'Check token split',
    })
    expect(toolAction('command_execution', "/bin/bash -lc 'ls -l test-plan'")).toMatchObject({
      verb: '运行',
      target: 'ls -l test-plan',
    })
  })

  it('合并 ACP/Antigravity 流式文本分片并去重末尾完整回复，保持 Markdown 链接与行内代码完整', () => {
    const ev = (seq: number, text: string): EventEnvelope => ({
      runId: 'r1',
      seq,
      ts: `2026-12-05T10:00:${String(seq).padStart(2, '0')}.000Z`,
      type: 'harness.message',
      nodeId: 'n',
      actor: { type: 'agent', role: 'qa', harness: 'antigravity', invocationId: 'inv-1' },
      data: { role: 'assistant', text },
      prevHash: '',
      hash: '',
    })
    const full = '已完成 commit `1e7f69b9` 复核，详见 [execution-summary.json](file:///tmp/execution-summary.json)。'
    const events: EventEnvelope[] = [
      ev(1, '已完成 commit `1e7f'),
      ev(2, '69b9` 复核，详见 [execution-summary.json'),
      ev(3, '](file:///tmp/execution-summary.json)。'),
      ev(4, full),
    ]
    const vm = buildSessionViewModel(events, false)
    const replies = vm.attempts[0]!.items.filter((i) => i.kind === 'reply')
    expect(replies).toHaveLength(1)
    expect(replies[0]!.text).toBe(full)
  })
})
