import type { RuntimeScheduling } from '@meshonal/core'

/** 没写时引擎用的值（core：DEFAULT_SPACE_LIMIT、DEFAULT_RESET_WAIT_MINUTES、retry.maxSameFailure）。 */
export const DEFAULTS = { space: 8, resetWaitMinutes: 360, maxSameFailure: 2 } as const

export const STRATEGY = {
  auto: { label: '智能挑选', hint: '先去掉没登录、冷却中、额度用尽的，剩下的按同角色成绩、剩余额度、忙不忙和你排的先后打分，分高的上。重试时优先接着原来的会话。' },
  ordered: { label: '按顺序', hint: '主选能用就一直用主选，用不了才按顺序往后换。' },
} as const

const minutes = (ms: number) => ms / 60_000
const trim = (n: number) => String(Math.round(n * 100) / 100)

/** 360 → 6 小时；90 → 1.5 小时；45 → 45 分钟；2880 → 2 天。 */
export function spanText(total: number): string {
  if (total >= 1440 && total % 1440 === 0) return `${total / 1440} 天`
  return total >= 60 ? `${trim(total / 60)} 小时` : `${trim(total)} 分钟`
}

export const resetWaitText = (value = DEFAULTS.resetWaitMinutes as number): string => value ? `最多等 ${spanText(value)}，恢复了自动继续` : '不等，直接停下叫你'

export function backoffText(value: number[] | undefined): string {
  if (!value?.length) return '不自动重试，直接停下叫你'
  return `隔 ${value.map((ms) => trim(minutes(ms))).join('、')} 分钟各再试一次`
}

export const backoffInput = (value: number[] | undefined): string => (value ?? []).map((ms) => trim(minutes(ms))).join(', ')

/** "1, 3, 10" → 毫秒；空串表示不重试。写错时返回一句说明。 */
export function parseBackoff(text: string): number[] | string {
  const parts = text.split(/[,，、\s]+/).filter(Boolean)
  const values = parts.map(Number)
  if (values.some((n) => !Number.isFinite(n) || n < 0 || n > 60)) return '用逗号隔开分钟数，每个 0 到 60'
  if (values.length > 10) return '最多写 10 个'
  return values.map((n) => Math.round(n * 60_000))
}

/** 上限输入框：空着是用默认（返回 undefined），写错返回 null。 */
export function parseLimit(text: string): number | undefined | null {
  if (!text.trim()) return undefined
  const n = Number(text)
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : null
}

export function limitsText(limits: RuntimeScheduling['limits'], nameOf: (id: string) => string): string {
  const own = Object.entries(limits?.harness ?? {}).map(([id, n]) => `${nameOf(id)} 最多 ${n} 个`)
  return own.length ? `${own.join('，')}；其余不单独限` : '不单独限'
}
