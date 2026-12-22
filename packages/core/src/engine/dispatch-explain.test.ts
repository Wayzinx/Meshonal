import { expect, it } from 'vitest'
import { explainDecision } from './dispatch-explain.js'
import { rankCandidates, type DispatchFacts, type HarnessLoad } from './dispatch-rank.js'

const facts = (harness: string, position: number, patch: Partial<DispatchFacts> = {}): DispatchFacts => ({ harness, position, record: { ok: 0, total: 0 }, ...patch })
const explain = (items: DispatchFacts[], load: Record<string, HarnessLoad> = {}) => {
  const candidates = rankCandidates(items, harness => load[harness] ?? { active: 0, limit: 8, full: false }, 'auto')
  return explainDecision({ position: candidates[0]!.position, candidates })
}

it('用主选时说明凭什么，没有数据就只说是主选', () => {
  expect(explain([facts('codex', 0), facts('trae', 1)])).toBe('主选')
  expect(explain([facts('codex', 0, { record: { ok: 11, total: 12 }, quotaPct: 62 }), facts('trae', 1)])).toBe('主选，这个角色最近 12 次成了 11 次，剩余额度 62%')
  expect(explain([facts('codex', 0, { session: true }), facts('trae', 1)])).toBe('主选，上一轮会话在它这里，接着干')
})

it('没用主选时说清它输在哪一项', () => {
  expect(explain([facts('codex', 0, { model: 'gpt', excluded: '冷却中（登录或认证失败，剩余约 14 分钟）' }), facts('trae', 1)])).toBe('没用主选 codex · gpt：冷却中（登录或认证失败，剩余约 14 分钟）')
  expect(explain([facts('codex', 0, { record: { ok: 0, total: 3 } }), facts('trae', 1)])).toBe('没用主选 codex：这个角色最近 3 次成了 0 次')
  expect(explain([facts('codex', 0, { quotaPct: 2 }), facts('trae', 1)])).toBe('没用主选 codex：剩余额度 2%')
  expect(explain([facts('codex', 0), facts('trae', 1)], { codex: { active: 2, limit: 2, full: true } })).toBe('没用主选 codex：已排满（2/2）')
  expect(explain([facts('codex', 0), facts('trae', 1, { session: true })])).toBe('没用主选 codex：上一轮会话在它这里，接着干')
})
