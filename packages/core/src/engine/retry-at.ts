/**
 * 从限流 / 额度类报错里读出厂商给的恢复时间。
 * 只认厂商明说的时间：结构化字段、Retry-After、"try again in 2h"、"resets 3pm (Asia/Shanghai)"、中文"将于…重置"。
 * 认不出返回 undefined，调用方退回固定退避；"Retrying in 2s" 这类 harness 自己的重试日志不算。
 */
export interface RetryAtHint {
  /** 预计恢复的时刻（epoch ms）。 */
  at: number
  source: 'field' | 'header' | 'message' | 'quota'
}

/** 厂商说的恢复时间超过这个就不信：多半是解析错了，或者是账单周期这类等不了的事。 */
export const MAX_RESET_WAIT_MS = 7 * 24 * 3_600_000

/** 到点后多等一会儿再打：厂商的窗口按秒对齐，本机时钟也可能偏一点。 */
export function resetGraceMs(waitMs: number): number {
  return Math.min(60_000, Math.max(1_000, Math.round(waitMs * 0.1)))
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DURATION = String.raw`(?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?![a-z])[\s,]*(?:and\s+)?)+`
const ZH_DURATION = String.raw`(?:\d+(?:\.\d+)?\s*(?:天|个?小时|分钟|分|秒钟?)\s*)+`
const ISO = String.raw`\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?`

const FIELD_AT = new RegExp(String.raw`["']?(?:resets?_at|resetsAt|resetAt)["']?\s*[:=]\s*["']?(\d{10,13}(?:\.\d+)?|${ISO})`, 'i')
const FIELD_SECONDS = /["']?(?:resets?_in_seconds|retry_after_seconds|retry_after|retryAfterSeconds|retryAfter)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)(?![\d.])/i
const FIELD_MS = /["']?(?:retry_after_ms|retryAfterMs)["']?\s*[:=]\s*["']?(\d+)/i
const CLAUDE_EPOCH = /limit reached\|(\d{10,13})/i
const HEADER_DATE = /\bretry-after\b["'\s:=]*((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT)/i
const HEADER_SECONDS = /\bretry[-_ ]after\b["'\s:=]*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)?(?![\w.])/i
const RELATIVE = new RegExp(String.raw`\b(?:try again|resets?|available again|usable again)\s+in\s+(${DURATION})`, 'i')
// 只认带时区的 ISO：不带时区的中文时间交给下面按北京时间解析，英文的不猜。
const ISO_NEAR = new RegExp(String.raw`(?:resets?|available|恢复|重置)[^\n\d]{0,12}(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))`, 'i')
const WALL = /\b(?:try again|resets?|available again)\s+(?:at\s+|on\s+)?(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?m\.?)?(?![\w:])(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i
const ZH_RELATIVE = new RegExp(String.raw`(${ZH_DURATION})(?:之|以)?后(?:再)?(?:重试|再试|恢复|重置|可用|解除)`)
const ZH_ABSOLUTE = /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*(\d{1,2})[:：时](\d{2})(?:[:：分](\d{2})秒?)?/
const ZH_ABSOLUTE_NEAR = new RegExp(String.raw`(?:(?:将|会)?(?:于|在)\s*${ZH_ABSOLUTE.source}\s*(?:后)?(?:重置|恢复|解除)|(?:重置|恢复)时间\s*[:：为是]?\s*${ZH_ABSOLUTE.source})`)

function unitMs(unit: string): number {
  const u = unit.toLowerCase()
  if (u === 'ms' || u.startsWith('milli')) return 1
  if (u === 'm' || u.startsWith('min') || u === '分' || u === '分钟') return 60_000
  if (u === 'h' || u.startsWith('h') || u.endsWith('小时')) return 3_600_000
  if (u === 'd' || u.startsWith('d') || u === '天') return 86_400_000
  return 1_000
}

function durationMs(phrase: string): number {
  let total = 0
  for (const match of phrase.matchAll(/(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|天|个?小时|分钟|分|秒钟?)/gi)) {
    total += Number(match[1]) * unitMs(match[2]!)
  }
  return total
}

function epoch(raw: string): number {
  const value = Number(raw)
  return raw.split('.')[0]!.length >= 13 ? value : value * 1000
}

/** 某时区在某时刻的 UTC 偏移（ms）；时区名不认识时返回 undefined。 */
function offsetOf(at: number, timeZone: string): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(new Date(at))
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value)
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(at / 1000) * 1000
  } catch {
    return undefined
  }
}

/** 墙上时间换成时刻；没给时区按本机时区。 */
function zoned(year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone?: string): number {
  const local = () => new Date(year, month, day, hour, minute, second).getTime()
  if (!timeZone) return local()
  const guess = Date.UTC(year, month, day, hour, minute, second)
  const first = offsetOf(guess, timeZone)
  if (first === undefined) return local()
  // 用猜出来的时刻再取一次偏移，夏令时切换当天也对得上
  const refined = offsetOf(guess - first, timeZone)
  return guess - (refined ?? first)
}

function today(now: number, timeZone?: string): { year: number; month: number; day: number } {
  if (!timeZone || offsetOf(now, timeZone) === undefined) {
    const date = new Date(now)
    return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate() }
  }
  const shifted = new Date(now + offsetOf(now, timeZone)!)
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate() }
}

function isoAt(raw: string, assumeZone?: string): number {
  const text = raw.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return Date.parse(text)
  const [date, time] = text.split('T') as [string, string]
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  const [hour, minute, second] = time.split(':').map(Number) as [number, number, number?]
  return zoned(year, month - 1, day, hour, minute, Math.floor(second ?? 0), assumeZone)
}

function wallClock(match: RegExpMatchArray, now: number): number | undefined {
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem, zone] = match
  if (!meridiem && minuteText === undefined) return undefined
  let hour = Number(hourText)
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined
    hour = hour % 12 + (meridiem.toLowerCase() === 'p' ? 12 : 0)
  }
  if (hour > 23) return undefined
  const minute = Number(minuteText ?? 0)
  const base = today(now, zone)
  if (monthName) {
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase())
    if (month < 0) return undefined
    const day = Number(dayText)
    const year = yearText ? Number(yearText) : base.year
    const at = zoned(year, month, day, hour, minute, 0, zone)
    return at > now || yearText ? at : zoned(year + 1, month, day, hour, minute, 0, zone)
  }
  const at = zoned(base.year, base.month, base.day, hour, minute, 0, zone)
  return at > now ? at : zoned(base.year, base.month, base.day + 1, hour, minute, 0, zone)
}

function zhAbsolute(groups: string[]): number {
  const [year, month, day, hour, minute, second] = groups.map(Number) as [number, number, number, number, number, number]
  // 国内厂商的提示不写时区，按北京时间算：跑在 UTC 的云机上也不会差 8 小时。
  return zoned(year, month - 1, day, hour, minute, Number.isFinite(second) ? second : 0, 'Asia/Shanghai')
}

type Rule = [RegExp, RetryAtHint['source'], (match: RegExpMatchArray, now: number) => number | undefined]
const RULES: Rule[] = [
  [CLAUDE_EPOCH, 'field', (m) => epoch(m[1]!)],
  [FIELD_AT, 'field', (m) => /^\d/.test(m[1]!) && !m[1]!.includes('-') ? epoch(m[1]!) : isoAt(m[1]!, 'UTC')],
  [FIELD_MS, 'field', (m, now) => now + Number(m[1])],
  [FIELD_SECONDS, 'field', (m, now) => now + Number(m[1]) * 1000],
  [HEADER_DATE, 'header', (m) => Date.parse(m[1]!)],
  [HEADER_SECONDS, 'header', (m, now) => now + Number(m[1]) * (m[2] ? unitMs(m[2]) : 1000)],
  [RELATIVE, 'message', (m, now) => now + durationMs(m[1]!)],
  [ISO_NEAR, 'message', (m) => isoAt(m[1]!)],
  [ZH_ABSOLUTE_NEAR, 'message', (m) => zhAbsolute((m[1] ? m.slice(1, 7) : m.slice(7, 13)) as string[])],
  [ZH_RELATIVE, 'message', (m, now) => now + durationMs(m[1]!)],
  [WALL, 'message', wallClock],
]

export function parseRetryAt(message: string, now = Date.now()): RetryAtHint | undefined {
  for (const [pattern, source, toAt] of RULES) {
    const match = message.match(pattern)
    if (!match) continue
    const at = toAt(match, now)
    if (at !== undefined && Number.isFinite(at) && at > now && at - now <= MAX_RESET_WAIT_MS) return { at, source }
  }
  return undefined
}

/** 给人看的恢复时间（本机时区）；括号里的 ISO 让下游（Lead、Goal-Drive）能原样读回来。 */
export function formatResetAt(at: number): string {
  return `${formatMoment(at)} 恢复（${new Date(at).toISOString()}）`
}

/** 给人看的时刻（本机时区）。 */
export function formatMoment(at: number): string {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
