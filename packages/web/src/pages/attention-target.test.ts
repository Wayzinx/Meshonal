import type { AttentionItem } from '@meshonal/core'
import { describe, expect, it } from 'vitest'
import { attentionHref, attentionTarget, nodeAttention } from './attention-target.js'

const repeat: AttentionItem = {
  requestId: 'retry:设计/1 ?&+#', nodeId: 'design-gate', runId: 'run-1', requirementId: 'REQ-4',
  kind: 'retry', form: 'choice', assignees: ['lin'], ask: '再次失败，如何处理？', createdAt: '2026-12-01',
}
const answer: AttentionItem = { ...repeat, requestId: 'review', form: 'approve', kind: 'node', assignees: ['wayne'] }
const done = { ...answer, requestId: 'already-voted', answeredAt: '2026-12-02' }
const items = [answer, repeat, done]
const mine = (item: AttentionItem) => !!item.assignees?.includes('wayne')
const link = (item: AttentionItem) => new URL(attentionHref(item.requestId), 'https://example.test').searchParams

describe('待办定位与范围', () => {
  it('运行抽屉仅允许单一待办直接审批，多个请求分别保留链接并排除其他运行和已处理项', () => {
    const elsewhere = { ...answer, requestId: 'other', runId: 'run-2' }
    expect(nodeAttention([...items, elsewhere], answer.runId, answer.nodeId)).toEqual({ requests: [answer, repeat], pending: undefined })
    expect(nodeAttention([answer, done, elsewhere], answer.runId, answer.nodeId).pending).toBe(answer)
    expect(nodeAttention(items, answer.runId, 'elsewhere').requests).toEqual([])
  })

  it('单条裁决链接保留原始 requestId，跳过本人筛选，不混入同节点的其他事项', () => {
    const query = link(repeat)
    query.set('view', 'done')
    const result = attentionTarget(query, 'mine', items, mine)
    expect(result.items).toEqual([repeat])
    expect(result.target).toBe(repeat)
    query.delete('requestId')
    expect(attentionTarget(query, 'mine', items, mine).items).toEqual([done])
  })

  it('已经处理过的链接只展示对应的历史记录，无效或空链接不回退到其他待办', () => {
    expect(attentionTarget(link(done), 'all', items, mine).items).toEqual([done])
    for (const id of ['', 'removed']) {
      const state = attentionTarget(new URLSearchParams({ requestId: id }), 'all', items, mine)
      expect(state.items).toEqual([])
      expect(state.target).toBeUndefined()
    }
  })

  it('个人入口的显式范围优先于本地偏好，待处理数量不包含历史记录', () => {
    const personal = attentionTarget(new URLSearchParams('scope=mine'), 'all', items, mine)
    expect(personal.items).toEqual([answer])
    expect(personal.mineCount).toBe(1)
    const team = attentionTarget(new URLSearchParams('scope=all'), 'mine', items, mine)
    expect(team.items).toEqual([answer, repeat])
    expect(team.pending).toHaveLength(2)
    expect(team.mineCount).toBe(1)
    expect(attentionTarget(new URLSearchParams('scope=wrong'), 'mine', items, mine).items).toEqual([answer])
  })

  it('查看已处理时，派发范围按已处理记录计数，待处理标签仍显示当前范围内的待办数', () => {
    const alsoDone = { ...done, requestId: 'done-again' }
    const result = attentionTarget(new URLSearchParams('view=done'), 'mine', [repeat, done, alsoDone], mine)
    expect(result.items).toEqual([done, alsoDone])
    expect(result.allCount).toBe(2)
    expect(result.mineCount).toBe(2)
    expect(result.pending).toHaveLength(0)
  })
})
