import { expect, it } from 'vitest'
import type { EventEnvelope } from '../types.js'
import { sessionReceipts } from './session-receipts.js'

const at = '2026-12-22T10:00:00.000Z'
const event = (type: string, data: unknown, actor: object) => ({ type, data, actor, ts: at }) as unknown as EventEnvelope
const byAgent = (type: string, data: unknown, invocationId: string) => event(type, data, { type: 'agent', role: 'qa', harness: 'h', invocationId })
const prompt = { role: 'user', text: '节点纠偏 #12：\n改为 v2' }

it('旧回合回复和人贴的投递标记不是纠偏回执；回执按实际调用关联', () => {
  const events = [event('harness.message', prompt, { type: 'human', id: 'alice' }), byAgent('invocation.finished', { outcome: 'ok' }, 'old')]
  expect(sessionReceipts(events).size).toBe(0)
  events.push(byAgent('harness.message', prompt, 'new'), byAgent('invocation.finished', { outcome: 'ok' }, 'old'))
  expect(sessionReceipts(events).get(12)).toEqual({ status: 'sent', label: '已进入调用', at })
  events.push(byAgent('harness.started', {}, 'new'))
  expect(sessionReceipts(events).get(12)).toEqual({ status: 'taken', label: '执行器已接手', at })
  events.push(byAgent('invocation.finished', { outcome: 'error', error: '调用超时' }, 'new'))
  expect(sessionReceipts(events).get(12)).toEqual({ status: 'refused', label: '本轮调用失败', at, reply: '调用超时' })
})

it('完成时带上看过这条消息那一轮的最后一条回复，别的轮次说的不算', () => {
  const said = (text: string, id: string) => byAgent('harness.message', { role: 'assistant', text }, id)
  const events = [
    said('上一轮的话', 'old'), byAgent('harness.message', prompt, 'new'), byAgent('harness.started', {}, 'new'),
    said('先看一下规格', 'new'), said('已改为 v2', 'new'), said('别的轮次', 'old'),
    byAgent('invocation.finished', { outcome: 'ok' }, 'new'),
  ]
  expect(sessionReceipts(events).get(12)).toMatchObject({ status: 'replied', reply: '已改为 v2' })
})

it('实时插话中断日志会显示打断回执，后续由新调用回执覆盖', () => {
  const log = event('log', { level: 'info', message: '已按人工插话 #25 中断当前回合，准备在原会话切入新指令。' }, { type: 'system', id: 'engine' })
  expect(sessionReceipts([log]).get(25)?.label).toBe('已打断当前回合，等待接手')
  const next = [log, byAgent('harness.message', { role: 'user', text: '节点纠偏 #25：\n改用 v2' }, 'new2'), byAgent('harness.started', {}, 'new2')]
  expect(sessionReceipts(next).get(25)?.label).toBe('执行器已接手')
})
