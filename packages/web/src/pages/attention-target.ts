import type { AttentionItem, NeedItem } from '@meshonal/core'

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

export interface AttentionListInput {
  /** 等人处理的完整清单（服务端给的唯一一份）。 */
  needs: NeedItem[]
  /** 全部审批与提问，含已处理的：单条详情和「已处理」从这里取。 */
  items: AttentionItem[]
  mineNeed: (need: NeedItem) => boolean
  mineItem: (item: AttentionItem) => boolean
}

/** 从需求或运行点进来的单条待办独立于列表筛选，退出后恢复原筛选。 */
export function attentionList(query: URLSearchParams, savedScope: AttentionScope, { needs, items, mineNeed, mineItem }: AttentionListInput) {
  const rawScope = query.get('scope')
  const scope = rawScope === 'mine' || rawScope === 'all' ? rawScope : savedScope
  const view: AttentionView = query.get('view') === 'done' ? 'done' : 'pending'
  const requestId = query.get('requestId')
  const answered = items.filter((item) => item.answeredAt)
  const mineNeeds = needs.filter(mineNeed), mineAnswered = answered.filter(mineItem)
  return {
    scope, view, requestId,
    target: requestId === null ? undefined : items.find((item) => item.requestId === requestId),
    pending: scope === 'mine' ? mineNeeds : needs,
    done: scope === 'mine' ? mineAnswered : answered,
    allCount: view === 'done' ? answered.length : needs.length,
    mineCount: view === 'done' ? mineAnswered.length : mineNeeds.length,
  }
}

export interface NeedGroup {
  /** 不给表示与某个需求无关：总管提案、空间级风险。 */
  requirementId?: string
  needs: NeedItem[]
}

/** 按需求归组。清单已经排过序，组的先后取组里最靠前的那一条；与需求无关的合成一组放在最后。 */
export function groupNeeds(needs: NeedItem[]): NeedGroup[] {
  const groups = new Map<string | undefined, NeedItem[]>()
  for (const need of needs) groups.set(need.requirementId, [...groups.get(need.requirementId) ?? [], need])
  return [...groups].sort(([a], [b]) => Number(a === undefined) - Number(b === undefined)).map(([requirementId, list]) => ({ ...(requirementId ? { requirementId } : {}), needs: list }))
}
