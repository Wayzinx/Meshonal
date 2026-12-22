import { TriangleAlert } from 'lucide-react'
import type { NeedItem } from '@meshonal/core'
import { askSteward } from '../lib/ui-store'

/** 需求 id → 挂在它上面的风险，高的在前。只从「待办」清单里取，不另外去读一份风险。 */
export type RiskIndex = Map<string, NeedItem[]>

export function riskIndex(needs: NeedItem[] | undefined): RiskIndex {
  const index: RiskIndex = new Map()
  for (const need of needs ?? []) {
    if (need.kind !== 'risk' || !need.requirementId) continue
    index.set(need.requirementId, [...index.get(need.requirementId) ?? [], need])
  }
  return index
}

/**
 * 需求行上的风险标记：高风险红、中风险橙；悬停看原因，点击把这条风险交给总管。
 * 标记只占一个图标位，没有风险时不渲染，避免整列都是"—"。
 */
export function RiskMark({ risks, reqId }: { risks?: NeedItem[]; reqId: string }) {
  if (!risks?.length) return null
  const top = risks[0]!
  const high = top.level === 'high'
  const more = risks.length > 1 ? `（另有 ${risks.length - 1} 条）` : ''
  return (
    <button
      type="button"
      className={`risk-mark pressable${high ? ' high' : ''}`}
      title={`${high ? '高风险' : '中风险'}：${top.title}${more}\n${top.detail ?? ''}\n点击让总管处理`}
      aria-label={`${high ? '高风险' : '中风险'}：${top.title}`}
      onClick={(e) => {
        e.stopPropagation()
        askSteward(`${reqId} 有风险：${top.title}。帮我看看怎么处理`, [{ type: 'requirement', id: reqId, label: reqId }])
      }}
    >
      <TriangleAlert aria-hidden />
      {risks.length > 1 && <span className="num">{risks.length}</span>}
    </button>
  )
}
