import type { AttentionItem } from '@meshonal/core'

export function attentionHref(requestId: string): string {
  return `/attention?${new URLSearchParams({ requestId })}`
}

/** 同一节点有多项请求时，先让用户核对问题，避免直接批准列表中的第一项。 */
export function nodeAttention(items: readonly AttentionItem[] | undefined, runId: string, nodeId: string | undefined) {
  const requests = items?.filter(a => a.runId === runId && a.nodeId === nodeId && !a.answeredAt) ?? []
  return { requests, pending: requests.length === 1 ? requests[0] : undefined }
}

export type AttentionScope = 'all' | 'mine'
export type AttentionView = 'pending' | 'done'

/** 从需求或运行点进来的单条待办独立于列表筛选，退出后恢复原筛选。 */
export function attentionTarget(query: URLSearchParams, savedScope: AttentionScope, all: AttentionItem[], mine: (item: AttentionItem) => boolean) {
  const rawScope = query.get('scope')
  const scope = rawScope === 'mine' || rawScope === 'all' ? rawScope : savedScope
  const requestId = query.get('requestId')
  const target = requestId === null ? undefined : all.find((a) => a.requestId === requestId)
  const view: AttentionView = query.get('view') === 'done' ? 'done' : 'pending'
  const inScope = (a: AttentionItem) => scope === 'all' || mine(a)
  const open = all.filter((a) => !a.answeredAt)
  const pending = open.filter(inScope)
  const byView = view === 'done' ? all.filter((a) => a.answeredAt) : open
  const visible = view === 'done' ? byView.filter(inScope) : pending
  const items = requestId === null ? visible : target ? [target] : []
  return { scope, view, requestId, target, items, pending, allCount: byView.length, mineCount: byView.filter(mine).length }
}
