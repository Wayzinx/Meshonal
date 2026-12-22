import type { AttentionItem, NeedItem } from '@meshonal/core'
import { describe, expect, it } from 'vitest'
import { attentionHref, attentionList, groupNeeds, nodeAttention, type AttentionScope } from './attention-target.js'

const repeat: AttentionItem = {
  requestId: 'retry:设计/1 ?&+#', nodeId: 'design-gate', runId: 'run-1', requirementId: 'REQ-4',
  kind: 'retry', form: 'choice', assignees: ['lin'], ask: '再次失败，如何处理？', createdAt: '2026-12-01',
}
const answer: AttentionItem = { ...repeat, requestId: 'review', form: 'approve', kind: 'node', assignees: ['wayne'] }
const done = { ...answer, requestId: 'already-voted', answeredAt: '2026-12-02' }
const items = [answer, repeat, done]
const need = (key: string, assignees: string[], requirementId?: string): NeedItem =>
  ({ key, kind: requirementId ? 'failure' : 'proposal', level: 'high', title: key, action: '看原因', href: '/', at: '2026-12-01', assignees, ...(requirementId ? { requirementId } : {}) })
const needs = [need('a', ['wayne'], 'REQ-4'), need('p', []), need('b', ['lin'], 'REQ-4')]
const list = (query: URLSearchParams | string, saved: AttentionScope, all = items) => attentionList(new URLSearchParams(query), saved, {
  needs, items: all, mineNeed: (item) => item.assignees.includes('wayne'), mineItem: (item) => !!item.assignees?.includes('wayne'),
})
const link = (item: AttentionItem) => new URL(attentionHref(item.requestId), 'https://example.test').searchParams

describe('待办定位与范围', () => {
  it('运行抽屉仅允许单一待办直接审批，多个请求分别保留链接并排除其他运行和已处理项', () => {
    const elsewhere = { ...answer, requestId: 'other', runId: 'run-2' }
    expect(nodeAttention([...items, elsewhere], answer.runId, answer.nodeId)).toEqual({ requests: [answer, repeat], pending: undefined })
    expect(nodeAttention([answer, done, elsewhere], answer.runId, answer.nodeId).pending).toBe(answer)
    expect(nodeAttention(items, answer.runId, 'elsewhere').requests).toEqual([])
  })

  it('单条链接按原始 requestId 定位，不受本人筛选影响；已处理的也能打开，无效的不回退到别的待办', () => {
    expect(list(link(repeat), 'mine').target).toBe(repeat)
    expect(list(link(done), 'all').target).toBe(done)
    for (const id of ['', 'removed']) expect(list(new URLSearchParams({ requestId: id }), 'all').target).toBeUndefined()
  })

  it('地址里的范围优先于本地偏好；待处理取统一清单，失败和提案也算', () => {
    const personal = list('scope=mine', 'all')
    expect(personal.pending.map((item) => item.key)).toEqual(['a'])
    expect(personal.mineCount).toBe(1)
    const team = list('scope=all', 'mine')
    expect(team.pending.map((item) => item.key)).toEqual(['a', 'p', 'b'])
    expect([team.allCount, team.mineCount]).toEqual([3, 1])
    expect(list('scope=wrong', 'mine').pending).toHaveLength(1)
  })

  it('查看已处理时，范围按已处理记录计数', () => {
    const alsoDone = { ...done, requestId: 'done-again' }
    const result = list('view=done', 'mine', [repeat, done, alsoDone])
    expect(result.done).toEqual([done, alsoDone])
    expect([result.allCount, result.mineCount]).toEqual([2, 2])
  })
})

it('按需求归组，先后跟着清单；与需求无关的放最后', () => {
  const groups = groupNeeds([need('p', []), need('x', [], 'REQ-9'), need('a', [], 'REQ-4'), need('y', [], 'REQ-9')])
  expect(groups.map((group) => [group.requirementId, group.needs.map((item) => item.key)])).toEqual([['REQ-9', ['x', 'y']], ['REQ-4', ['a']], [undefined, ['p']]])
})
