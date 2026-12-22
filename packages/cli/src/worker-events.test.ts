import { expect, it } from 'vitest'
import type { WorkerHarnessEvent } from './worker-acp.js'
import { workerEventBatches } from './worker-events.js'

function send(events: WorkerHarnessEvent[]) {
  const batches = [...workerEventBatches(events)]
  for (const batch of batches) {
    const field = 'a'.repeat(128)
    const payload = { id: field, claimId: field, harness: field, session: field, events: batch }
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(128 * 1024)
  }
  return batches
}

const tool = (output: string, input = 'cat evidence.txt'): WorkerHarnessEvent =>
  ({ type: 'tool_call', callId: 't1', phase: 'end', tool: 'command_execution', input, output, ok: false })

it('按 JSON 请求大小拆批，分离相邻的长工具结果，保留最后的正文和顺序', () => {
  const events: WorkerHarnessEvent[] = [
    { type: 'started', sessionId: 's' },
    tool('中'.repeat(11391)), tool('"\n'.repeat(21000)), tool('中'.repeat(24000)),
    { type: 'message', role: 'assistant', text: '已核实' },
  ]
  const batches = send(events)
  expect(batches.length).toBeGreaterThan(1)
  expect(batches.flat()).toEqual(events)
  expect(send([])).toEqual([])
})

it('单条工具事件就超限时标明已记录范围和原始字节数，末尾报错仍在，不改变原始事件', () => {
  const output = '开头' + '中🚲\n"\u0001'.repeat(30000) + '最后报错'
  const original = tool(output)
  const [result, final] = send([original, { type: 'message', role: 'assistant', text: 'done' }]).flat()
  expect(result).toMatchObject({ ok: false, callId: 't1', phase: 'end', input: original.input })
  expect(result!.output).toMatch(/^开头.*最后报错$/s)
  expect(result!.output).toContain(`[Meshonal 记录已截断，原文 ${Buffer.byteLength(output)} 字节，仅保留首尾]`)
  expect(result!.output).not.toMatch(/[\uD800-\uDFFF]/u)
  expect(original.output).toBe(output)
  expect(final?.text).toBe('done')
})

it('工具的输入和返回都很大时各自保留首尾，短返回不会被超长输入挤掉', () => {
  const huge = '头' + '🌿'.repeat(45000) + '尾'
  const [both, short] = send([tool(huge, huge), tool('失败', huge)]).flat()
  expect(both!.input).toMatch(/^头.*记录已截断.*尾$/s)
  expect(both!.output).toMatch(/^头.*记录已截断.*尾$/s)
  expect(short?.output).toBe('失败')
})

it('超长正文无损拆分，换行、控制字符及非 BMP 字符都不丢失', () => {
  const text = '中文😀\n\0'.repeat(30001) + '末尾'
  const pieces = send([{ type: 'message', role: 'assistant', text }]).flat()
  expect(pieces.length).toBeGreaterThan(1)
  expect(pieces.map(e => e.text).join('')).toBe(text)
  for (const part of pieces) {
    expect(part.role).toBe('assistant')
    expect(part.text).not.toMatch(/[\uD800-\uDFFF]/u)
  }
})
