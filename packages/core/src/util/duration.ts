/** 时长写法 30m / 2h / 1d 换成毫秒；没给时为 undefined。 */
export function timeboxMs(value?: string): number | undefined {
  if (value === undefined) return undefined
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/.exec(value)
  if (!match || Number(match[1]) <= 0) throw new Error(`时限无效：${value}，请使用 30m、2h 或 1d`)
  return Number(match[1]) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]!]!)
}
