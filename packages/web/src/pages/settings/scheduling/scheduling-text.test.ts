import { expect, it } from 'vitest'
import { backoffInput, backoffText, limitsText, parseBackoff, parseLimit, resetWaitText, spanText } from './scheduling-text'

it('时长说成人话', () => {
  expect([45, 60, 90, 360, 1440, 2880].map(spanText)).toEqual(['45 分钟', '1 小时', '1.5 小时', '6 小时', '1 天', '2 天'])
  expect(resetWaitText()).toBe('最多等 6 小时，恢复了自动继续')
  expect(resetWaitText(0)).toBe('不等，直接停下叫你')
})

it('重试间隔来回换算不走样；写错给出说明，空着表示不重试', () => {
  expect(backoffText([60_000, 180_000, 600_000])).toBe('隔 1、3、10 分钟各再试一次')
  expect(backoffText(undefined)).toBe(backoffText([]))
  expect(parseBackoff(backoffInput([30_000, 180_000]))).toEqual([30_000, 180_000])
  expect(parseBackoff('1，3、10')).toEqual([60_000, 180_000, 600_000])
  expect(parseBackoff(' ')).toEqual([])
  expect(parseBackoff('一分钟')).toContain('分钟数')
  expect(parseBackoff('61')).toContain('0 到 60')
})

it('上限：空着用默认，1 到 64 的整数才算对', () => {
  expect([parseLimit(''), parseLimit('4'), parseLimit('0'), parseLimit('2.5'), parseLimit('65')]).toEqual([undefined, 4, null, null, null])
  expect(limitsText({ harness: { codex: 2 } }, (id) => id.toUpperCase())).toBe('CODEX 最多 2 个；其余不单独限')
  expect(limitsText(undefined, String)).toBe('不单独限')
})
