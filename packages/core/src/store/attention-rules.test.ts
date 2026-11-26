import { expect, it } from 'vitest'
import type { AttentionItem } from '../interfaces.js'
import { validateAnswer, AttentionAlreadyAnsweredError } from './attention-rules.js'
const item: AttentionItem = { requestId: 'q', runId: 'r', nodeId: 'n', requirementId: 'REQ-1', ask: '?', form: 'approve', createdAt: '' }
it('共用表单规则拒绝未知决定和不匹配回答', () => {
  expect(() => validateAnswer(item, { decision: 'approve' })).not.toThrow()
  expect(() => validateAnswer(item, { decision: 'reject' })).not.toThrow()
  expect(() => validateAnswer(item, { answer: 'text' })).toThrow('不接受')
  expect(() => validateAnswer({ ...item, form: 'answer' }, { decision: 'unknown', answer: 'text' })).toThrow('不支持')
  expect(() => validateAnswer({ ...item, form: 'answer' }, { answer: ' ' })).toThrow('不能为空')
  expect(() => validateAnswer({ ...item, form: 'choice', choices: ['A'] }, { decision: 'choice', answer: 'B' })).toThrow('必须')
  expect(() => validateAnswer({ ...item, form: 'choice', choices: ['A'] }, { decision: 'choice', answer: 'A' })).not.toThrow()
  expect(() => validateAnswer({ ...item, answeredAt: 'now' }, { decision: 'approve' })).toThrow(AttentionAlreadyAnsweredError)
})

it('备注只跟选项回答走：选项原文保持可精确比较，审批和文本回答不收第二份说明', () => {
  const choice: AttentionItem = { ...item, form: 'choice', choices: ['已修复，开始复测', '暂不修复'] }
  expect(() => validateAnswer(choice, { decision: 'choice', answer: '已修复，开始复测', note: '修复已随 MR !123 部署到 QA' })).not.toThrow()
  // 把说明拼进选项原文会让 workflow 里的条件比较失配，所以仍然拒绝。
  expect(() => validateAnswer(choice, { decision: 'choice', answer: '已修复，开始复测（MR !123）' })).toThrow('必须')
  expect(() => validateAnswer(choice, { decision: 'choice', answer: '暂不修复', note: ' ' })).toThrow('备注不能为空')
  expect(() => validateAnswer(item, { decision: 'approve', note: '同意' })).toThrow('备注只用于选项待办')
  expect(() => validateAnswer({ ...item, form: 'answer' }, { answer: 'text', note: '补充' })).toThrow('备注只用于选项待办')
})
