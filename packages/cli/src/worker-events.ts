import type { WorkerHarnessEvent } from './worker-acp.js'

// /events 的请求上限为 128 KiB。给会话、认领信息及 JSON 外壳预留空间。
const BUDGET = 127 * 1024
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

function boundary(text: string, index: number) {
  return /[\uDC00-\uDFFF]/.test(text[index] ?? '') ? index - 1 : index
}

function excerpt(text: string, budget: number) {
  if (size(text) <= budget) return text
  const marker = `\n[Meshonal 记录已截断，原文 ${Buffer.byteLength(text)} 字节，仅保留首尾]\n`
  const preview = (side: number) => text.slice(0, boundary(text, side)) + marker + text.slice(boundary(text, text.length - side))
  // 按 JSON 转义后的实际字节数限制，控制字符、中文和表情的开销都不同。
  let low = 0, high = Math.min(budget, Math.floor(text.length / 2))
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (size(preview(mid)) <= budget) low = mid
    else high = mid - 1
  }
  return preview(low)
}

function* fit(event: WorkerHarnessEvent): Generator<WorkerHarnessEvent> {
  if (size(event) <= BUDGET) {
    yield event
    return
  }
  // 正文是增量，可无损拆分。工具结束事件按 callId 合并，多发一次会覆盖前一段。
  if (event.type === 'message' && event.text && event.text.length > 2) {
    const split = boundary(event.text, Math.floor(event.text.length / 2))
    if (split > 0) {
      yield* fit({ ...event, text: event.text.slice(0, split) })
      yield* fit({ ...event, text: event.text.slice(split) })
      return
    }
  }
  if (event.type === 'tool_call') {
    const { input = '', output, ...meta } = event
    const available = BUDGET - size(meta) - 32
    if (available > 1024) {
      const inputLimit = output ? Math.max(Math.floor(available / 2), available - size(output)) : available
      const captured = excerpt(input, inputLimit)
      yield { ...meta, input: captured, ...(output === undefined ? {} : { output: excerpt(output, available - size(captured)) }) }
      return
    }
  }
  yield { type: 'message', role: 'system', text: '设备单条事件的元数据过大，无法完整回传。' }
}

export function* workerEventBatches(events: WorkerHarnessEvent[]): Generator<WorkerHarnessEvent[]> {
  let batch: WorkerHarnessEvent[] = []
  let bytes = 0
  for (const event of events) {
    for (const part of fit(event)) {
      const length = size(part)
      if (batch.length && bytes + length + 1 > BUDGET) {
        yield batch
        batch = []
        bytes = 0
      }
      bytes += length + (batch.length ? 1 : 0)
      batch.push(part)
    }
  }
  if (batch.length) yield batch
}
