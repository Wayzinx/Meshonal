import { expect, it } from 'vitest'
import type { MeshonalConfig } from '../types.js'
import { decideInputs, inlineLimits, manifestLine, type PromptInput } from './context-inputs.js'

const input = (path: string, text: string, extra: Partial<PromptInput> = {}): PromptInput => ({ path, version: 1, text, isFinal: false, ...extra })

it('按声明顺序附小文件，单份超限、合计超额、超出硬上限的各自给出原因', () => {
  const decisions = decideInputs([
    input('a.md', '甲'.repeat(50)), input('big.md', '乙'.repeat(200)), input('b.md', '丙'.repeat(80)), input('c.md', '丁'.repeat(40)),
  ], [], { room: 1000, maxTokens: 100, maxFileTokens: 150 })
  expect(decisions.map(({ input, inline, reason }) => [input.path, inline, reason])).toEqual([
    ['a.md', true, undefined],
    ['big.md', false, '体积超过自动内联上限，只给路径'],
    ['b.md', false, '超出自动内联额度，只给路径'],
    ['c.md', true, undefined],
  ])
  const forced = decideInputs([input('big.md', '乙'.repeat(200)), input('huge.md', '戊'.repeat(900))], [{ path: '*.md', inline: true }], { room: 1000, maxTokens: 0, maxFileTokens: 0 })
  expect(forced.map(({ inline, reason }) => [inline, reason])).toEqual([[true, undefined], [false, '超出上下文预算，只给路径']])
  expect(decideInputs([input('x.json', '{}')], [{ path: 'x.json', inline: false }, { path: '*.json', inline: true }], { room: 1000, maxTokens: 100, maxFileTokens: 100 })[0])
    .toMatchObject({ inline: false, reason: '声明为按需读取，只给路径' })
})

it('清单行带绝对路径、版本、体积和一句概要；配置只覆盖写了的项', () => {
  const [json, final, text] = decideInputs([
    input('cases/m.json', JSON.stringify({ id: 1, title: 't', covers: [] })),
    input('spec/prd.md', '前言\n# 需求说明\n正文', { version: 3, isFinal: true, finalSlot: 'spec' }),
    input('evidence/run.log', '\n第一行日志\n第二行', { version: undefined }),
  ], [{ path: '**', inline: false }], { room: 1000, maxTokens: 1000, maxFileTokens: 1000 })
  expect(manifestLine('/ws', json!)).toMatch(/^- \/ws\/cases\/m\.json（v1，约 \d+ token）：JSON 字段：id, title, covers$/)
  expect(manifestLine('/ws', final!)).toMatch(/^- \/ws\/spec\/prd\.md（v3 最终版·spec，约 \d+ token）：需求说明$/)
  expect(manifestLine('/ws', text!)).toMatch(/^- \/ws\/evidence\/run\.log（最新，约 \d+ token）：第一行日志$/)
  expect(inlineLimits({ contextInline: { maxFileTokens: 500 } } as MeshonalConfig)).toEqual({ maxTokens: 12000, maxFileTokens: 500 })
})
