import { describe, expect, it } from 'vitest'
import type { RequirementOutcome } from '../api.js'
import { acceptanceLabel, hasExplicitCriteria, releaseVerdict, requirementGroup, requirementPhase } from './outcome.js'

const outcome = (flow: RequirementOutcome['flow']): RequirementOutcome => ({ flow, acceptance: { status: 'pending', met: 0, total: 5 } })

describe('requirementPhase', () => {
  it.each([
    ['none', 'draft', 'draft'], ['running', 'active', 'running'], ['waiting', 'active', 'waiting'], ['interrupted', 'active', 'interrupted'],
    ['blocked', 'active', 'blocked'], ['finished', 'active', 'review'], ['finished', 'delivered', 'delivered'], ['running', 'archived', 'archived'],
  ] as const)('流程 %s、状态 %s → %s', (flow, status, expected) => {
    expect(requirementPhase({ status, outcome: outcome(flow) })).toBe(expected)
  })
  it('有待办时先说等人处理；已交付和已归档不被待办顶掉', () => {
    expect(requirementPhase({ status: 'active', outcome: outcome('blocked'), pendingAttention: 1 })).toBe('waiting')
    expect(requirementPhase({ status: 'delivered', outcome: outcome('finished'), pendingAttention: 1 })).toBe('delivered')
  })
})

it('分组不看待办：阻塞的需求有没有人在等都算阻塞，每个需求只落一组', () => {
  const group = (flow: RequirementOutcome['flow'], pendingAttention = 0) => requirementGroup({ status: 'active', outcome: outcome(flow), pendingAttention })
  expect([group('blocked', 2), group('waiting', 1), group('interrupted'), group('running'), group('finished', 1), group('none')])
    .toEqual(['blocked', 'active', 'active', 'active', 'review', 'draft'])
})

it('自动补的「完成目标：…」不算写了验收标准', () => {
  const criteria = (...texts: string[]) => ({ criteria: texts.map((text) => ({ text })) }) as never
  expect([criteria(), criteria('完成目标：导出'), criteria('导出不乱码'), criteria('完成目标：导出', '导出不乱码')].map(hasExplicitCriteria)).toEqual([false, false, true, true])
})

describe('releaseVerdict', () => {
  it.each([
    ['准出', 'pass'], ['有限条件准出', 'conditional'], ['有条件准出', 'conditional'], ['不准出', 'blocked'], ['不予准出', 'blocked'], ['暂不准出', 'blocked'],
    // 研发测试循环的判决不是准出结论
    ['pass', undefined], ['修复', undefined],
  ] as const)('%s → %s', (text, expected) => { expect(releaseVerdict(text)).toBe(expected) })
  it.each([['approved', 'pass'], ['conditional', 'conditional'], ['no-go', 'blocked'], ['unknown', undefined]] as const)('约定文件里接受英文 %s → %s', (text, expected) => {
    expect(releaseVerdict(text, true)).toBe(expected)
  })
})

it('验收文案说清差多少、谁担保', () => {
  expect(acceptanceLabel({ status: 'pending', met: 0, total: 5 })).toBe('0/5')
  expect(acceptanceLabel({ status: 'ready', met: 5, total: 5 })).toBe('5/5，等你验收')
  expect(acceptanceLabel({ status: 'accepted', met: 3, total: 5, waived: 2 })).toBe('已验收（2 项由人担保）')
  expect(acceptanceLabel({ status: 'none', met: 0, total: 0 })).toBe('没写验收标准')
})
