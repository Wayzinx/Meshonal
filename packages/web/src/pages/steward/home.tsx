import { useEffect, useRef, useState } from 'react'
import { CornerDownRight, ShieldCheck } from 'lucide-react'
import type { Risk, StewardContextRef } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { DigestCard } from '../../components/steward/digest-card'
import { markDigestSeen, peekDigest } from '../../components/steward/digest-session'
import { RiskCard } from '../../components/steward/risk-card'
import { EmptyState, ErrorState, Skeleton, SkeletonCard, SkeletonText, useStagger } from '../../components/ui'

export interface StewardHomeSummary {
  summary: string
  at?: string
  attentionCount: number
  riskCount: number
  highRiskCount: number
  error?: string
}

function HomeSkeleton() {
  return (
    <div className="stwp-home" role="status" aria-label="正在读取汇报">
      <div className="stw-digest">
        <Skeleton w={120} h={11} />
        <SkeletonText lines={2} width="70%" />
        <div className="stw-digest-grid">
          <SkeletonCard height={150} />
          <SkeletonCard height={150} />
        </div>
      </div>
    </div>
  )
}

/**
 * 管家页没选会话时的右栏："今天"——最新汇报 + 风险清单 + 可以直接问的问题；展开 / 打开即标已读（digest-session.ts）。
 * ask：直接用这句话开一个新会话；markSeen=false 时仅预览不标已读（折叠条展开后再标）；onSummary 供折叠摘要条同步实时结论与计数。
 */
export function StewardHome({
  ask,
  suggestions,
  markSeen = true,
  onSummary,
}: {
  ask: (text: string, ctx?: StewardContextRef[]) => void
  suggestions: string[]
  markSeen?: boolean
  onSummary?: (info: StewardHomeSummary) => void
}) {
  const ds = useSource()
  const digest = useAsync((d) => peekDigest(d), [])
  const risks = useAsync((d) => d.risks(), [])
  const [local, setLocal] = useState<Record<string, Risk>>({})
  const [showQuiet, setShowQuiet] = useState(false)
  const onSummaryRef = useRef(onSummary)
  onSummaryRef.current = onSummary
  // 打开或展开汇报后标已读一次（服务端记 digest.open、清未读）
  const digestId = digest.data?.id
  useEffect(() => {
    if (markSeen && digestId) markDigestSeen(ds, digestId)
  }, [ds, digestId, markSeen])
  const all = (risks.data ?? []).map((r) => local[r.key] ?? r)
  const open = all.filter((r) => r.state === 'open').sort((a, b) => (a.level === b.level ? b.lastSeenAt.localeCompare(a.lastSeenAt) : a.level === 'high' ? -1 : 1))
  const quiet = all.filter((r) => r.state === 'snoozed' || r.state === 'ignored')
  const openRiskCount = open.length
  const highRiskCount = open.filter((r) => r.level === 'high').length
  useEffect(() => {
    const report = onSummaryRef.current
    if (!report) return
    if (digest.data) {
      report({
        summary: digest.data.summary,
        at: digest.data.at,
        attentionCount: digest.data.attention.length,
        riskCount: risks.data ? openRiskCount : digest.data.risks.length,
        highRiskCount: risks.data ? highRiskCount : digest.data.risks.filter((r) => r.level === 'high').length,
      })
    } else if (digest.error) {
      report({ summary: digest.error.message, attentionCount: 0, riskCount: 0, highRiskCount: 0, error: digest.error.message })
    }
  }, [digest.data, digest.error, risks.data, openRiskCount, highRiskCount])
  const st = useStagger(risks.data ? open.length : 0)
  const onRisk = (r: Risk) => setLocal((cur) => ({ ...cur, [r.key]: r }))
  const onAsk = (text: string, ctx: StewardContextRef[]) => ask(text, ctx)

  if (digest.error && !digest.data) return <ErrorState error={digest.error} onRetry={digest.reload} />
  if (!digest.data) return <HomeSkeleton />
  const d = { ...digest.data, risks: digest.data.risks.map((r) => local[r.key] ?? r).filter((r) => r.state === 'open') }
  return (
    <div className="stwp-home">
      <DigestCard digest={d} onRisk={onRisk} onAsk={onAsk} />

      <section className="stwp-sec" aria-label="风险">
        <h3 className="stwp-sec-h">
          全部风险
          <span className="stw-count num">{open.length}</span>
          {quiet.length > 0 && (
            <button type="button" className="btn btn-ghost btn-sm stwp-sec-more" aria-expanded={showQuiet} onClick={() => setShowQuiet((v) => !v)}>
              {showQuiet ? '收起' : `已推迟 / 已忽略 ${quiet.length} 条`}
            </button>
          )}
        </h3>
        {risks.error && !risks.data ? (
          <ErrorState compact error={risks.error} onRetry={risks.reload} />
        ) : !risks.data ? (
          <SkeletonCard height={120} />
        ) : open.length === 0 ? (
          <EmptyState compact icon={ShieldCheck} title="没有未处理的风险" body="风险由规则产生：等人太久、预算、停滞、重复失败等" />
        ) : (
          <div className="stwp-risks">
            {open.map((r, i) => (
              <RiskCard key={r.key} risk={r} onChange={onRisk} onAsk={onAsk} {...st(i)} />
            ))}
          </div>
        )}
        <div className="expand" data-open={showQuiet}>
          <div>
            <div className="stwp-risks stwp-risks-quiet">
              {quiet.map((r) => (
                <RiskCard key={r.key} risk={r} onChange={onRisk} onAsk={onAsk} />
              ))}
            </div>
          </div>
        </div>
      </section>

      {suggestions.length > 0 && (
        <section className="stwp-sec" aria-label="可以问">
          <h3 className="stwp-sec-h">可以直接问</h3>
          <div className="stw-welcome-list">
            {suggestions.map((s) => (
              <button key={s} type="button" className="stw-welcome-item pressable" onClick={() => ask(s)}>
                <CornerDownRight aria-hidden />
                <span>{s}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
