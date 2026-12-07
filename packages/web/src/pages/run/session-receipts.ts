import type { EventEnvelope, EventPayloads } from '@meshonal/core'

/** 只有后续调用的 started / finished 或中断日志才是执行者的回执，服务端收件或旧回合的最后一条回复都不算。 */
export function sessionReceipts(events: EventEnvelope[]) {
  const sent = new Map<string, number>(), receipts = new Map<number, string>()
  for (const event of events) {
    if (event.type === 'log') {
      const { message } = event.data as EventPayloads['log']
      const steered = /^已按人工插话 #(\d+) 中断当前回合/.exec(message)
      if (steered && !receipts.has(Number(steered[1]))) receipts.set(Number(steered[1]), '已打断当前回合，等待接手')
      continue
    }
    if (event.actor.type !== 'agent' || !event.actor.invocationId) continue
    const id = event.actor.invocationId
    if (event.type === 'harness.message') {
      const data = event.data as EventPayloads['harness.message']
      const ref = data.role === 'user' && /^节点纠偏 #(\d+)：\n/.exec(data.text)
      if (ref) { sent.set(id, Number(ref[1])); receipts.set(Number(ref[1]), '已进入调用') }
    }
    const seq = sent.get(id)
    if (!seq) continue
    if (event.type === 'harness.started') receipts.set(seq, '执行器已接手')
    if (event.type === 'invocation.finished') {
      const { outcome } = event.data as EventPayloads['invocation.finished']
      receipts.set(seq, outcome === 'ok' ? '执行器已完成本轮' : outcome === 'cancelled' ? '本轮已取消' : '本轮调用失败')
    }
  }
  return receipts
}
