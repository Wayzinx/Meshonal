import { expect, it } from 'vitest'
import { rankCandidates, type DispatchFacts, type HarnessLoad } from './dispatch-rank.js'

const idle: HarnessLoad = { active: 0, limit: 4, full: false }
const facts = (harness: string, position: number, patch: Partial<DispatchFacts> = {}): DispatchFacts => ({ harness, position, record: { ok: 0, total: 0 }, ...patch })
const order = (items: DispatchFacts[], load: Record<string, HarnessLoad> = {}, strategy: 'auto' | 'ordered' = 'auto') =>
  rankCandidates(items, harness => load[harness] ?? idle, strategy).map(item => item.harness)

it('没有数据时就是配置顺序，第三个以后同分也不乱', () => {
  expect(order(['a', 'b', 'c', 'd', 'e'].map((id, i) => facts(id, i)))).toEqual(['a', 'b', 'c', 'd', 'e'])
})

it('偶尔失败一两次不换人，主选连着失败三次才让给备用', () => {
  const primary = (ok: number, total: number) => order([facts('a', 0, { record: { ok, total } }), facts('b', 1)])[0]
  expect(primary(0, 1)).toBe('a')
  expect(primary(0, 2)).toBe('a')
  expect(primary(0, 3)).toBe('b')
  expect(primary(10, 13)).toBe('a')
})

it('额度见底、已经排满时让给备用；原会话在它那里就等它', () => {
  expect(order([facts('a', 0, { quotaPct: 40 }), facts('b', 1)])[0]).toBe('a')
  expect(order([facts('a', 0, { quotaPct: 3 }), facts('b', 1)])[0]).toBe('b')
  const full = { a: { active: 2, limit: 2, full: true } }
  expect(order([facts('a', 0), facts('b', 1)], full)[0]).toBe('b')
  expect(order([facts('a', 0, { session: true }), facts('b', 1)], full)[0]).toBe('a')
})

it('排除的放最后并写明原因，按顺序派时不打分', () => {
  const items = [facts('a', 0, { excluded: '额度已用完' }), facts('b', 1, { record: { ok: 0, total: 20 } }), facts('c', 2)]
  expect(order(items)).toEqual(['c', 'b', 'a'])
  const ranked = rankCandidates(items, () => idle, 'ordered')
  expect(ranked.map(item => [item.harness, item.score, item.excluded])).toEqual([['b', undefined, undefined], ['c', undefined, undefined], ['a', undefined, '额度已用完']])
})

it('每一分都写得出来历', () => {
  const [top] = rankCandidates([facts('a', 0, { record: { ok: 11, total: 12 }, quotaPct: 62 })], () => ({ active: 1, limit: 4, full: false }), 'auto')
  expect(top!.factors!.map(item => item.detail)).toEqual(['主选', '这个角色最近 12 次成了 11 次', '剩余额度 62%', '正在跑 1 个'])
  expect(top!.score).toBe(top!.factors!.reduce((sum, item) => sum + item.points, 0))
})
