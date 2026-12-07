import type { EventEnvelope, EventPayloads } from '../types.js'

export const sessionWaitLog = { begin: '节点对话等待人工回复，五分钟无新消息后交还工作流。', end: '节点会话已结束等待。' } as const
export const sessionClock = { type: 'system', id: 'node-session' } as const

export function sessionWaitPhase(event: EventEnvelope) {
  if (event.type !== 'log' || event.actor.type !== 'system' || event.actor.id !== sessionClock.id) return
  const { message } = event.data as EventPayloads['log']
  return message === sessionWaitLog.begin ? 'begin' : message === sessionWaitLog.end ? 'end' : undefined
}
