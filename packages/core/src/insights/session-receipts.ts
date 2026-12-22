import type { DelegationStatus, EventEnvelope, EventPayloads, Timestamp } from '../types.js'

/** 人发给在跑节点的一条消息走到哪了。 */
export interface SessionReceipt {
  status: Extract<DelegationStatus, 'sent' | 'taken' | 'replied' | 'refused'>
  label: string
  at: Timestamp
  /** 执行者看过这条消息的那一轮：最后一条回复，没做成时是原因。 */
  reply?: string
}

/**
 * 按消息的事件号给出回执。只有后续调用的 started / finished 或中断日志才是执行者的回执，
 * 服务端收件或旧回合的最后一条回复都不算。
 */
export function sessionReceipts(events: EventEnvelope[]): Map<number, SessionReceipt> {
  const turns = new Map<string, { seq: number; reply?: string }>()
  const receipts = new Map<number, SessionReceipt>()
  for (const event of events) {
    if (event.type === 'log') {
      const { message } = event.data as EventPayloads['log']
      const steered = /^已按人工插话 #(\d+) 中断当前回合/.exec(message)
      if (steered && !receipts.has(Number(steered[1]))) receipts.set(Number(steered[1]), { status: 'sent', label: '已打断当前回合，等待接手', at: event.ts })
      continue
    }
    if (event.actor.type !== 'agent' || !event.actor.invocationId) continue
    const id = event.actor.invocationId
    const turn = turns.get(id)
    if (event.type === 'harness.message') {
      const data = event.data as EventPayloads['harness.message']
      const ref = data.role === 'user' && /^节点纠偏 #(\d+)：\n/.exec(data.text)
      if (ref) {
        turns.set(id, { seq: Number(ref[1]) })
        receipts.set(Number(ref[1]), { status: 'sent', label: '已进入调用', at: event.ts })
      } else if (turn && data.role === 'assistant' && data.text.trim()) turn.reply = data.text
    } else if (turn && event.type === 'harness.started') {
      receipts.set(turn.seq, { status: 'taken', label: '执行器已接手', at: event.ts })
    } else if (turn && event.type === 'invocation.finished') {
      const { outcome, error } = event.data as EventPayloads['invocation.finished']
      const label = outcome === 'ok' ? '执行器已完成本轮' : outcome === 'cancelled' ? '本轮已取消' : '本轮调用失败'
      const reply = outcome === 'ok' ? turn.reply : error ?? label
      receipts.set(turn.seq, { status: outcome === 'ok' ? 'replied' : 'refused', label, at: event.ts, ...(reply ? { reply } : {}) })
    }
  }
  return receipts
}
