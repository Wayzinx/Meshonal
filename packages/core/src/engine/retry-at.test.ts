import { expect, it } from 'vitest'
import { formatResetAt, parseRetryAt, resetGraceMs } from './retry-at.js'

const now = Date.parse('2026-12-02T06:00:00Z')
const at = (message: string) => parseRetryAt(message, now)

it.each([
  ['Claude AI usage limit reached|1796198400', Date.parse('2026-12-02T08:00:00Z')],
  ['{"error":{"type":"usage_limit_reached","resets_at":1796198400}}', Date.parse('2026-12-02T08:00:00Z')],
  ['{"error":{"type":"usage_limit_reached","resets_in_seconds":5400}}', now + 5_400_000],
  ['{"resetsAt":"2026-12-02T09:30:00Z"}', Date.parse('2026-12-02T09:30:00Z')],
  ['{"reset_at":"2026-12-02 09:30:00"}', Date.parse('2026-12-02T09:30:00Z')],
  ['{"error":{"code":"rate_limited","retry_after_ms":1500}}', now + 1_500],
])('结构化字段：%s', (message, expected) => {
  expect(at(message)).toEqual({ at: expected, source: 'field' })
})

it.each([
  ['上游返回 HTTP 429（retry-after 30s）：rate limited', now + 30_000],
  ['Provider request HTTP 429: request rejected; retry-after 120s', now + 120_000],
  ['Retry-After: 45', now + 45_000],
  ['retry after 2 minutes', now + 120_000],
  ['retry-after Wed, 02 Dec 2026 06:10:00 GMT', Date.parse('2026-12-02T06:10:00Z')],
])('Retry-After：%s', (message, expected) => {
  expect(at(message)).toEqual({ at: expected, source: 'header' })
})

it.each([
  ['You\'ve hit your usage limit. Upgrade to Pro or try again in 2 hours 3 minutes.', now + (2 * 60 + 3) * 60_000],
  ['Rate limit reached for gpt-5 in organization org-x on tokens per min. Please try again in 1m30s.', now + 90_000],
  ['Please try again in 6ms.', now + 6],
  ['weekly limit resets in 4 days', now + 4 * 86_400_000],
  ['5-hour limit reached ∙ resets 3pm (Asia/Shanghai)', Date.parse('2026-12-02T07:00:00Z')],
  ['Claude usage limit reached. Your limit will reset at 1am (Asia/Shanghai).', Date.parse('2026-12-02T17:00:00Z')],
  ['Weekly limit reached ∙ resets Dec 5, 10am (UTC)', Date.parse('2026-12-05T10:00:00Z')],
  ['try again at Dec 3rd, 2026 9:04 AM (UTC)', Date.parse('2026-12-03T09:04:00Z')],
  ['已达到 5 小时的使用上限。您的限额将在 2026-12-02 16:30:00 重置。', Date.parse('2026-12-02T08:30:00Z')],
  ['重置时间：2026年12月2日 18:00', Date.parse('2026-12-02T10:00:00Z')],
  ['请求过于频繁，请 5 分钟后重试', now + 300_000],
  ['额度已用完，2小时30分钟后恢复', now + 9_000_000],
  ['codex 额度用完或被限流（预计 12月2日 15:00 恢复（2026-12-02T07:00:00.000Z））', Date.parse('2026-12-02T07:00:00Z')],
])('文案：%s', (message, expected) => {
  expect(at(message)).toEqual({ at: expected, source: 'message' })
})

it('只给时钟时间、没给时区时按本机时区；已经过了就算明天', () => {
  const noon = new Date(2026, 11, 2, 12, 0, 0)
  expect(parseRetryAt('limit reached · resets 11am', noon.getTime())?.at).toBe(new Date(2026, 11, 3, 11, 0, 0).getTime())
  expect(parseRetryAt('limit reached · resets 1pm', noon.getTime())?.at).toBe(new Date(2026, 11, 2, 13, 0, 0).getTime())
})

it('只给月日、日期已过时算明年', () => {
  const yearEnd = Date.parse('2026-12-30T00:00:00Z')
  expect(parseRetryAt('resets Jan 2, 8am (UTC)', yearEnd)?.at).toBe(Date.parse('2027-01-02T08:00:00Z'))
})

it.each([
  'HTTP 429 rate_limit',
  'API Error: 429 · Retrying in 5 seconds… (attempt 3/10)',
  'try again later',
  'resets at 7',
  '{"resets_at":1700000000}',
  'try again in 30 days',
  'retry-after 0',
])('认不出或不可信时不猜：%s', (message) => {
  expect(at(message)).toBeUndefined()
})

it('宽限：等待时长的 10%，夹在 1–60 秒之间', () => {
  expect(resetGraceMs(2_000)).toBe(1_000)
  expect(resetGraceMs(100_000)).toBe(10_000)
  expect(resetGraceMs(5 * 3_600_000)).toBe(60_000)
})

it('格式化后的文字能原样读回', () => {
  const reset = Date.parse('2026-12-02T09:15:00Z')
  expect(formatResetAt(reset)).toMatch(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2} 恢复（2026-12-02T09:15:00\.000Z）$/)
  expect(at(`预计 ${formatResetAt(reset)}`)?.at).toBe(reset)
})
