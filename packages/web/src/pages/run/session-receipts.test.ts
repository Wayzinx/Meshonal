import type { EventEnvelope } from '@meshonal/core'
import { expect, it } from 'vitest'
import { sessionReceipts } from './session-receipts'

it('旧回合回复和人贴的投递标记不是纠偏回执；回执按实际调用关联', () => {
  const event = (type: string, data: unknown, id?: string) => ({ type, data, actor: id ? { type: 'agent', role: 'qa', harness: 'h', invocationId: id } : { type: 'human', id: 'alice' } }) as EventEnvelope
  const prompt = { role: 'user', text: '节点纠偏 #12：\n改为 v2' }
  const past = [event('harness.message', prompt), event('invocation.finished', { outcome: 'ok' }, 'old')]
  expect(sessionReceipts(past).size).toBe(0)
  const sent = [...past, event('harness.message', prompt, 'new'), event('invocation.finished', { outcome: 'ok' }, 'old')]
  expect(sessionReceipts(sent).get(12)).toBe('已进入调用')
  sent.push(event('harness.started', {}, 'new'))
  expect(sessionReceipts(sent).get(12)).toBe('执行器已接手')
  sent.push(event('invocation.finished', { outcome: 'error' }, 'new'))
  expect(sessionReceipts(sent).get(12)).toBe('本轮调用失败')
})

it('实时插话中断日志会显示打断回执，后续由新调用回执覆盖', () => {
  const event = (type: string, data: unknown, id?: string) => ({ type, data, actor: id ? { type: 'agent', role: 'qa', harness: 'h', invocationId: id } : { type: 'system', id: 'engine' } }) as EventEnvelope
  const log = event('log', { level: 'info', message: '已按人工插话 #25 中断当前回合，准备在原会话切入新指令。' }, 'old')
  expect(sessionReceipts([log]).get(25)).toBe('已打断当前回合，等待接手')
  const next = [log, event('harness.message', { role: 'user', text: '节点纠偏 #25：\n改用 v2' }, 'new2'), event('harness.started', {}, 'new2')]
  expect(sessionReceipts(next).get(25)).toBe('执行器已接手')
})
