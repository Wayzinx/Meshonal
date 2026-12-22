import { describe, expect, it } from 'vitest'
import type { ReleaseBasis, ReleaseDecision, RequirementOutcome } from '../api.js'
import type { EvidenceOrigin } from '../types.js'
import { acceptanceLabel, basisLabel, basisWarning, hasExplicitCriteria, originLabel, releaseVerdict, requirementGroup, requirementPhase } from './outcome.js'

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

describe('准出依据', () => {
  const at = '2026-12-22T00:00:00.000Z', head = 'abcdef1234567890abcdef1234567890abcdef12'
  const platform: EvidenceOrigin = { path: 'evidence/summary.json', by: 'platform', at, tested: { dir: '.', head, tree: head, at } }
  const qa: EvidenceOrigin = { path: 'evidence/execution-summary.json', by: 'agent', who: 'qa', at, claimedCommit: '1E7F69B99D40' }
  const release = (basis: ReleaseBasis): ReleaseDecision => ({ verdict: 'pass', label: '准出', source: 'artifact', at, basis })

  it('说清结果是谁给的、测的哪个提交；agent 自报的提交要标出来', () => {
    expect(originLabel(platform)).toBe('平台执行，测的是 abcdef1')
    expect(originLabel(qa)).toBe('qa 自己填写，自报提交 1E7F69B')
    expect(originLabel({ path: 'a', by: 'human', who: 'wayne', at })).toBe('wayne 填写')
    expect(originLabel({ path: 'a', by: 'unknown', at })).toBe('来源不明')
    expect(basisLabel({ level: 'platform', evidence: [platform] })).toBe('用例结果由平台执行，测的是 abcdef1')
    expect(basisLabel({ level: 'self', evidence: [qa, qa] })).toBe('用例结果和准出结论都是 qa 给的，平台没有执行过，自报提交 1E7F69B')
    expect(basisLabel({ level: 'other', evidence: [qa] })).toContain('用例结果由 qa 填写，平台没有执行过')
    expect(basisLabel({ level: 'none', evidence: [] })).toBe('没有引用任何用例结果')
  })
  it('自己给自己判、没引用结果、测完又改了代码，才提示依据站不住', () => {
    expect(basisWarning(release({ level: 'platform', evidence: [platform] }))).toBeUndefined()
    expect(basisWarning(release({ level: 'other', evidence: [qa] }))).toBeUndefined()
    expect(basisWarning(release({ level: 'self', evidence: [qa] }))).toBe('跑用例和给结论的是同一个角色')
    expect(basisWarning(release({ level: 'none', evidence: [] }))).toBe('没有引用任何用例结果')
    expect(basisWarning(release({ level: 'platform', evidence: [platform], stale: '之后又改了 src/a.ts' }))).toBe('之后又改了 src/a.ts，没有重跑')
    expect(basisWarning(undefined)).toBeUndefined()
  })
})
