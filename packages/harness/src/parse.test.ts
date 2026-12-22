import type { Usage } from '@meshonal/core'
import { describe, expect, it } from 'vitest'
import { addUsage, readUsage } from './parse.js'

describe('共享用量累加', () => {
  it.each([false, true])('可选字段只在一侧提供时保留，输入不可变（交换顺序：%s）', reverse => {
    const reported = Object.freeze({ inputTokens: 10, outputTokens: 2, cachedTokens: 0, costUsd: 0.25 })
    const basic = Object.freeze({ inputTokens: 3, outputTokens: 1 })
    const [left, right]: [Usage, Usage] = reverse ? [basic, reported] : [reported, basic]
    const total = addUsage(left, right)
    expect(total).toEqual({ inputTokens: 13, outputTokens: 3, cachedTokens: 0, costUsd: 0.25, unpricedTokens: 4 })
    expect(total).not.toBe(left)
    expect(total).not.toBe(right)
  })

  it('连续累加保留缓存和费用，未报告的字段不编造零值', () => {
    const first: Usage = { inputTokens: 1, outputTokens: 2 }
    const second: Usage = { inputTokens: 3, outputTokens: 4 }
    const basic = addUsage(first, second)
    expect(basic).toEqual({ inputTokens: 4, outputTokens: 6 })
    expect(basic).not.toHaveProperty('cachedTokens')
    expect(basic).not.toHaveProperty('costUsd')
    const total = addUsage(
      addUsage(basic, { inputTokens: 2, outputTokens: 1, cachedTokens: 3, costUsd: 0.5 }),
      { inputTokens: 1, outputTokens: 0, cachedTokens: 2, costUsd: 0.25 },
    )
    expect(total).toEqual({ inputTokens: 7, outputTokens: 7, cachedTokens: 5, costUsd: 0.75, unpricedTokens: 10 })
    expect(basic).toEqual({ inputTokens: 4, outputTokens: 6 })
  })
})

describe('输入 Token 统一成"含缓存的总输入"', () => {
  it.each([
    ['Claude Code：读写缓存另计', { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 }, false, { inputTokens: 1050, outputTokens: 20, cachedTokens: 900 }],
    ['Codex：缓存已在输入里', { input_tokens: 1000, output_tokens: 20, cached_input_tokens: 900 }, false, { inputTokens: 1000, outputTokens: 20, cachedTokens: 900 }],
    ['DSH：读写缓存另计', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 50 }, true, { inputTokens: 1050, outputTokens: 20, cachedTokens: 900 }],
    ['Qwen Code：字段同名，但输入已含缓存', { input_tokens: 1000, output_tokens: 20, cache_read_input_tokens: 900, total_tokens: 1020 }, false, { inputTokens: 1000, outputTokens: 20, cachedTokens: 900 }],
    ['没报缓存就不编造', { input_tokens: 100, output_tokens: 20 }, false, { inputTokens: 100, outputTokens: 20 }],
  ] as const)('%s', (_name, raw, camelCase, expected) => expect(readUsage(raw, camelCase)).toEqual(expected))
})
