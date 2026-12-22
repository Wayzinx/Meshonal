import { useState } from 'react'
import { ChevronDown, ChevronRight, Coins } from 'lucide-react'
import type { ProjectOverview, QualityStatus, RequirementSummary } from '@meshonal/core'
import { CountUp } from '../../components/ui'
import { Sparkline } from '../../components/viz'
import { costOf, fmtCost, fmtShare, fmtTokens, totalTokens } from '../../lib/format'
import { Link } from '../../lib/router'
import { qualityTile } from '../overview-quality'

const SHARE_COLORS = ['var(--c-1)', 'var(--c-2)', 'var(--c-3)', 'var(--c-4)', 'var(--c-6)', 'var(--c-5)']

function TokenShare({ reqs }: { reqs: RequirementSummary[] }) {
  const items = reqs.filter((r) => totalTokens(r.usage) > 0).sort((a, b) => totalTokens(b.usage) - totalTokens(a.usage))
  const total = items.reduce((s, r) => s + totalTokens(r.usage), 0)
  if (!total) return null
  return (
    <div className="share-wrap">
      <div className="share-bar" aria-label="按需求拆分">
        {items.map((r, i) => (
          <span key={r.id} title={`${r.id} ${r.title} · ${fmtTokens(totalTokens(r.usage))}`} style={{ flex: totalTokens(r.usage) / total, background: SHARE_COLORS[i % SHARE_COLORS.length] }} />
        ))}
      </div>
      <div className="share-legend">
        {items.slice(0, 3).map((r, i) => (
          <span key={r.id} className="share-legend-item">
            <i style={{ background: SHARE_COLORS[i % SHARE_COLORS.length] }} aria-hidden />
            <span className="mono">{r.id}</span>
            <span className="num">{Math.round((totalTokens(r.usage) / total) * 100)}%</span>
          </span>
        ))}
      </div>
    </div>
  )
}

/** 累计用量与质量摘要条：默认安静单行展示 3 个核心读数，展开后渐进披露按需求占比、14 天趋势与质量日志入口；质量异常始终高亮外露。 */
export function UsageStrip({ p, quality }: { p: ProjectOverview; quality?: QualityStatus }) {
  const [open, setOpen] = useState(false)
  const tokens = totalTokens(p.totals.usage)
  const cost = costOf(p.totals.usage)
  const cached = p.totals.usage.cachedTokens ?? 0
  // 输入已含缓存；老版本记录的 Claude 用量没把缓存算进输入，封顶避免超过 100%
  const cacheRate = cached ? Math.min(100, Math.round((cached / p.totals.usage.inputTokens) * 100)) : 0
  const daily = p.totals.daily ?? []
  const active = daily.some((d) => d.runs > 0)
  const points = daily.map((d) => `${d.day.slice(5)} · ${d.runs} 次运行 · ${fmtTokens(d.tokens)} Token`)
  const qt = qualityTile(p.totals, p.requirements, quality)
  const isAlert = qt.tone === 'failed' || qt.tone === 'waiting'
  const alertTitle = qt.tone === 'failed' ? '质量日志异常' : '校验锚点落后'
  return (
    <section className="ov-telemetry" data-alert={isAlert ? qt.tone : undefined} aria-label="用量与质量遥测">
      <div className="ov-tel-bar">
        <span className="ov-tel-metric" title={cost.title ?? '累计 Token 用量'}>
          <Coins aria-hidden />
          <span className="ov-tel-k">累计 Token</span>
          <span className="ov-tel-v mono num">
            <CountUp value={tokens} from0 format={(v) => fmtTokens(Math.round(v))} />
          </span>
          {cost.usd === undefined ? (
            tokens > 0 && <span className="ov-tel-sub">成本未上报</span>
          ) : (
            <span className="ov-tel-sub mono num">
              <CountUp value={cost.usd} from0 format={(v) => `${cost.coverage === undefined ? '' : '≥'}${fmtCost(v)}`} />
            </span>
          )}
        </span>
        <span className="ov-tel-sep" aria-hidden />
        <span className="ov-tel-metric" title="缓存读取 ÷ 输入（输入已含缓存）">
          <span className="ov-tel-k">缓存命中</span>
          <span className="ov-tel-v mono num">{cacheRate}%</span>
        </span>
        <span className="ov-tel-sep" aria-hidden />
        <button
          type="button"
          className={`ov-tel-quality pressable${isAlert ? ' is-alert' : ''}`}
          data-tone={qt.tone}
          onClick={qt.onClick}
          title={qt.title}
        >
          {qt.icon}
          {isAlert ? (
            <>
              <span className="ov-tel-q-badge">{alertTitle}</span>
              {!open && <span className="ov-tel-q-hint truncate">{qt.hint}</span>}
            </>
          ) : (
            <>
              <span className="ov-tel-k">校验</span>
              <span className="ov-tel-v mono num">{qt.value}</span>
              <span className="ov-tel-sub">
                拦下 <b className="mono num">{p.totals.intercepted ?? 0}</b>
              </span>
            </>
          )}
        </button>
        <span className="spacer" />
        <button type="button" className="ov-tel-toggle pressable" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? '收起明细' : '展开明细'}
          <ChevronDown className="ov-tel-chev" aria-hidden />
        </button>
      </div>
      <div className="expand" data-open={open}>
        <div>
          <div className="ov-tel-detail">
            <div className="ov-tel-block">
              <div className="ov-tel-block-head">
                <span>按需求 Token 占比</span>
                {cost.coverage !== undefined && (
                  <span className="ov-tel-block-meta" title={cost.title}>
                    成本覆盖 <b className="mono num">{fmtShare(cost.coverage)}</b>
                  </span>
                )}
              </div>
              {tokens > 0 ? <TokenShare reqs={p.requirements} /> : <span className="ov-tel-empty">暂无用量记录</span>}
            </div>
            {active && (
              <div className="ov-tel-block">
                <div className="ov-tel-block-head">
                  <span>近 {daily.length} 天每日 Token</span>
                </div>
                <div className="ov-tel-spark-wrap">
                  <Sparkline width={220} height={26} values={daily.map((d) => d.tokens)} points={points} label={`近 ${daily.length} 天每日 Token（按运行开始日）`} />
                </div>
              </div>
            )}
            <div className="ov-tel-block">
              <div className="ov-tel-block-head">
                <span>{qt.label}</span>
                <span className="ov-tel-actions">
                  <button type="button" className="ov-tel-link" onClick={qt.onClick}>
                    {isAlert ? '查看质量日志' : '按拦截查看'}
                    <ChevronRight aria-hidden />
                  </button>
                  {!isAlert && (
                    <Link to="/settings?tab=quality" className="ov-tel-link">
                      质量日志
                      <ChevronRight aria-hidden />
                    </Link>
                  )}
                </span>
              </div>
              <div className="ov-tel-q-meta" data-tone={qt.tone}>
                {qt.hint}
              </div>
              {qt.children}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
