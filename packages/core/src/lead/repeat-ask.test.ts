import { expect, it } from 'vitest'
import type { AttentionItem } from '../interfaces.js'
import { askSimilarity, findRepeatedAsk, REPEAT_ASK_THRESHOLD, repeatedAskMessage } from './repeat-ask.js'

// 取自一次真实需求：Lead 在两天里把"请回填授权""请给夹具凭证"各问了两遍，人每次都答"按推荐来"。
const fixture = '**待确认**：S01 的只读 Get 冒烟应使用哪个现有 QA 测试资源？（推荐：提供能查到部署、租户和测试表的非敏感夹具引用；影响：可据此把清单 v2 中空缺的目标资源填实，供执行前核对。）'
const grantA = '**待确认**：请通过管家确认本轮准入报告可用的写权限，生效后回填角色和单文件路径。（推荐：仅为 `dataleap-selftest` 开通 `evidence/real-run-support/role-review/s01-s17-qa-admission.md` 的写权限；影响：可重新派发准入核验并安排独立评审。）'
const grantB = '**待确认**：请在管家落实单文件授权后，回填已生效的角色和可写路径。（推荐：仅为 `dataleap-selftest` 开通 `evidence/real-run-support/role-review/s01-s17-qa-admission.md` 的写权限；影响：可派发这两条只读用例的准入核验并安排独立评审。）'
const receiptA = '**待确认**：请回填北京 QA 负责人为 S01 与 S17=false 确认同表夹具的脱敏链接或记录编号。（推荐：提供能关联部署 lane 和构建号、租户、唯一表标识、非敏感设置基线及只读授权的 QA 回执。影响：据此核验两条用例的执行准入。）'
const receiptB = '**待确认**：请直接粘贴北京 QA 负责人为 S01 与 S17=false 确认的同表夹具脱敏链接或记录编号。（推荐：使用能关联部署 lane、构建号、租户、唯一表标识、非敏感设置基线及只读授权的 QA 回执。影响：收到可追溯凭证后才能核验两条用例的正式准入。）'

const item = (requestId: string, ask: string, extra: Partial<AttentionItem> = {}): AttentionItem =>
  ({ requestId, runId: 'run-1', nodeId: 'lead', requirementId: 'REQ-1', ask, form: 'answer', createdAt: '2026-11-23T10:00:00.000Z', ...extra })

it('换说法的同一个问题相似度高于阈值，不同的问题远低于阈值', () => {
  expect(askSimilarity(grantA, grantB)).toBeGreaterThan(REPEAT_ASK_THRESHOLD)
  expect(askSimilarity(receiptA, receiptB)).toBeGreaterThan(REPEAT_ASK_THRESHOLD)
  for (const [a, b] of [[fixture, grantA], [fixture, receiptA], [grantA, receiptA], [grantB, receiptB]] as const) expect(askSimilarity(a, b)).toBeLessThan(0.3)
  expect(askSimilarity('是否上线？', '是否上线?')).toBe(1)
  expect(askSimilarity('', '是否上线？')).toBe(0)
})

it('只在 Lead 自己发过的 answer / choice 提问里找重复，取最相似的一条', () => {
  const earlier = [item('q1', fixture), item('q2', grantA, { answeredAt: '2026-11-23T11:00:00.000Z', answer: '按推荐来' }), item('q3', receiptA)]
  expect(findRepeatedAsk(grantB, earlier)?.requestId).toBe('q2')
  expect(findRepeatedAsk(receiptB, earlier)?.requestId).toBe('q3')
  expect(findRepeatedAsk('回归范围按影响面分析的六个维度执行，可以吗？', earlier)).toBeUndefined()
  // 节点发起的待办、审批类待办不参与：评审打回后重新送审是正常流程。
  expect(findRepeatedAsk(grantB, [item('n1', grantA, { nodeId: 'review-cases' }), item('a1', grantA, { form: 'approve' })])).toBeUndefined()
})

it('拒绝理由带上次的答复，并告诉 Lead 接下来怎么办', () => {
  const answered = repeatedAskMessage(item('q2', grantA, { answeredAt: '2026-11-23T11:00:00.000Z', answer: '按推荐来' }))
  expect(answered).toContain('q2')
  expect(answered).toContain('「按推荐来」')
  expect(answered).toContain('记为风险或阻塞项后继续推进')
  expect(repeatedAskMessage(item('q3', receiptA))).toContain('已有待办在等回答（q3）')
})
