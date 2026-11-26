import type { AttentionItem } from '../interfaces.js'

export class AttentionAlreadyAnsweredError extends Error {
  constructor(requestId: string) {
    super(`待办已处理：${requestId}`)
    this.name = 'AttentionAlreadyAnsweredError'
  }
}

export function validateAnswer(item: AttentionItem, input: { decision?: string; answer?: string; note?: string }): void {
  if (item.answeredAt !== undefined) throw new AttentionAlreadyAnsweredError(item.requestId)
  // 备注只给选项待办：审批的意见、文本回答的正文本来就在 answer 里，再收一份会出现两处说法。
  if (input.note !== undefined && input.decision !== 'choice') throw new Error('备注只用于选项待办；审批意见和文本回答直接写在 answer 里')
  if (input.note !== undefined && !input.note.trim()) throw new Error('备注不能为空')
  if (input.decision === 'choice') {
    if (item.form !== 'choice') throw new Error(`待办表单 ${item.form} 不接受选项回答`)
    if (!item.choices?.includes(input.answer ?? '')) throw new Error(`回答必须是以下选项之一：${(item.choices ?? []).join(', ')}`)
    return
  }
  if (input.decision === 'approve' || input.decision === 'reject') {
    if (item.form !== 'approve') throw new Error(`待办表单 ${item.form} 不接受审批决定`)
    return
  }
  if (input.decision !== undefined) throw new Error(`不支持的回答决定：${input.decision}`)
  if (item.form !== 'answer') throw new Error(`待办表单 ${item.form} 不接受文本回答`)
  if (!input.answer?.trim()) throw new Error('回答不能为空')
}
