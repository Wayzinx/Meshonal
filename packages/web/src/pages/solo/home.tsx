import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, ChevronDown, CircleCheck, FileText } from 'lucide-react'
import type { StewardContextRef, StewardPick } from '@meshonal/core'
import { Link } from '../../lib/router'
import { personalSteward } from '../../lib/space'
import { prefersReducedMotion } from '../../lib/motion'
import { useAsync } from '../../api'
import { Bee } from '../../components/mascot'
import { useEntityFocus } from '../../components/steward/focus'
import { LaneTrack } from '../../components/viz'
import { EmptyState, Skeleton, useStagger } from '../../components/ui'
import { StewardHome, type StewardHomeSummary } from '../steward/home'
import { TonePill } from './entity/shared'

const greeting = () => {
  const h = new Date().getHours()
  return h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 13 ? '中午好' : h < 18 ? '下午好' : '晚上好'
}

/** 输入框上方：精炼节拍蜂 + 利落问候与一句克制说明（docs/design/46 §2）。 */
export function SoloHero() {
  const shared = !personalSteward(location.pathname)
  const space = useAsync((ds) => (shared ? ds.space().then((s) => s.name) : Promise.resolve(undefined)), [shared])
  return (
    <div className="solo-hello">
      <Bee className="solo-hello-bee" state="greet" size={56} interactive follow label={shared ? '总管' : '管家'} />
      <h1>{shared ? (space.data ? `${space.data} 的总管` : '总管') : `${greeting()}，有什么要我做的？`}</h1>
      <p className="solo-hello-sub faint">{shared ? <>此处对话对空间成员可见。<Link to="/steward?room=team">进入团队讨论与派工</Link></> : '跨空间查进度、处理待办。对话保存在 Hub，其他空间成员不可见。'}</p>
    </div>
  )
}

const QUICK = ['今天有什么进展', '哪些运行失败了', '谁卡住了', '研发用的什么模型']
const PICK_PREVIEW = 3

function PickRow({ p, onOpen, style, className }: { p: StewardPick; onOpen: (p: StewardPick) => void; style?: React.CSSProperties; className?: string }) {
  const s = p.snapshot
  const sub = [p.ref.spaceId, s.status, p.why && p.reason !== 'waiting' ? p.why : undefined].filter(Boolean).join(' · ')
  return (
    <button type="button" className={`solo-pick-row pressable${className ? ` ${className}` : ''}`} style={style} onClick={() => onOpen(p)}>
      <span className="solo-pick-main">
        <span className="solo-pick-head">
          <span className="solo-pick-id mono">{p.ref.id}</span>
          <span className="solo-pick-title truncate">{s.title}</span>
        </span>
        {sub && <span className="solo-pick-sub truncate">{sub}</span>}
      </span>
      <span className="solo-pick-side">
        {s.stages && s.stages.length > 0 && <LaneTrack size="sm" cells={s.stages.map((x, i) => ({ key: `${i}`, label: x.label, status: x.status }))} />}
        <TonePill tone={s.tone} />
        <ArrowUpRight className="solo-pick-go" aria-hidden />
      </span>
    </button>
  )
}

/**
 * 输入框下方：3–4 个安静建议胶囊、「需要留意」精简卡片条（默认前 3 项，可渐进展开）、「今日汇报与风险」单行折叠概览条。
 * 点一条需要留意的事项：打开详情，不代替用户发送问题。
 */
export function SoloHome({ ask, defaultBriefOpen = false }: { ask: (text: string, ctx?: StewardContextRef[]) => void; defaultBriefOpen?: boolean }) {
  const picks = useAsync((ds) => ds.stewardPicks(6), [])
  const focus = useEntityFocus()
  const [showAllPicks, setShowAllPicks] = useState(false)
  const [briefOpen, setBriefOpen] = useState(defaultBriefOpen)
  const [brief, setBrief] = useState<StewardHomeSummary>()
  const briefWrap = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (defaultBriefOpen) setBriefOpen(true)
  }, [defaultBriefOpen])

  // 从动态侧栏点汇报 / 风险时，focusAnchor 会直接给内部锚点加 jump-highlight；若此时处于收起态，自动展开并滚到视野中
  useEffect(() => {
    const el = briefWrap.current
    if (!el || briefOpen) return
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        const target = r.target
        if (target instanceof HTMLElement && target.classList.contains('jump-highlight')) {
          setBriefOpen(true)
          setTimeout(() => target.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }), 240)
          break
        }
      }
    })
    mo.observe(el, { attributes: true, subtree: true, attributeFilter: ['class'] })
    return () => mo.disconnect()
  }, [briefOpen])

  const waiting = (picks.data ?? []).filter((p) => p.reason === 'waiting').length
  const visibleQuick = waiting > 0 ? QUICK.slice(0, 3) : QUICK
  const headPicks = (picks.data ?? []).slice(0, PICK_PREVIEW)
  const restPicks = (picks.data ?? []).slice(PICK_PREVIEW)
  const st = useStagger(headPicks.length)

  const open = (p: StewardPick) => {
    focus?.open({ ref: p.ref })
  }

  return (
    <div className="solo-home">
      <div className="suggest-row solo-chips" aria-label="可以这样问">
        {waiting > 0 && (
          <button type="button" className="suggest-chip pressable" onClick={() => ask('有哪些等我决定的事？')}>
            问问我的待办
          </button>
        )}
        {visibleQuick.map((q) => (
          <button key={q} type="button" className="suggest-chip pressable" onClick={() => ask(q)}>
            {q}
          </button>
        ))}
      </div>

      <section className="solo-sec" aria-label="需要留意">
        <div className="solo-sec-head">
          <h2 className="solo-sec-h">需要留意</h2>
          {restPicks.length > 0 && (
            <button type="button" className="solo-sec-toggle" aria-expanded={showAllPicks} onClick={() => setShowAllPicks((v) => !v)}>
              {showAllPicks ? '收起' : `展开其余 ${restPicks.length} 项`}
              <ChevronDown className="solo-chev" data-open={showAllPicks || undefined} aria-hidden />
            </button>
          )}
        </div>
        {picks.error && !picks.data ? (
          <p className="faint solo-sec-err">{picks.error.message}</p>
        ) : !picks.data ? (
          <div className="solo-picks-list solo-picks-sk">
            {[0, 1, 2].map((i) => (
              <div key={i} className="solo-pick-sk-row">
                <Skeleton h={14} w="54%" r={4} />
                <Skeleton h={12} w="22%" r={4} />
              </div>
            ))}
          </div>
        ) : picks.data.length === 0 ? (
          <EmptyState compact icon={CircleCheck} title="暂无需要留意的事项" body="直接提问，或输入 @ 引用需求、运行或节点。" />
        ) : (
          <div className="solo-picks-list">
            {headPicks.map((p, i) => {
              const s = st(i)
              return <PickRow key={`${p.ref.spaceId}/${p.ref.id}`} p={p} onOpen={open} style={s.style} className={s.className} />
            })}
            {restPicks.length > 0 && (
              <div className="expand" data-open={showAllPicks} inert={!showAllPicks}>
                <div className="solo-picks-more">
                  {restPicks.map((p) => (
                    <PickRow key={`${p.ref.spaceId}/${p.ref.id}`} p={p} onOpen={open} />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="solo-sec solo-brief" aria-label="今日汇报与风险">
        <button
          type="button"
          className="solo-brief-bar pressable"
          aria-expanded={briefOpen}
          onClick={() => {
            const next = !briefOpen
            setBriefOpen(next)
            if (next) {
              setTimeout(() => briefWrap.current?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }), 180)
            }
          }}
        >
          <FileText className="solo-brief-icon" aria-hidden />
          <span className="solo-brief-label">今日汇报</span>
          <span className="solo-brief-sep" aria-hidden />
          <span className="solo-brief-preview truncate">
            {!brief ? <Skeleton w="64%" h={13} r={4} /> : brief.error ? '汇报暂时无法读取，点击查看' : brief.summary}
          </span>
          {brief && !brief.error && (
            <span className="solo-brief-counts">
              {brief.attentionCount > 0 && (
                <span className="solo-brief-pill" data-tone="waiting">
                  待处理 <b className="num">{brief.attentionCount}</b>
                </span>
              )}
              {brief.riskCount > 0 && (
                <span className="solo-brief-pill" data-tone={brief.highRiskCount > 0 ? 'failed' : 'waiting'}>
                  风险 <b className="num">{brief.riskCount}</b>
                </span>
              )}
              {brief.attentionCount === 0 && brief.riskCount === 0 && <span className="solo-brief-ok faint">无异常</span>}
            </span>
          )}
          <span className="solo-brief-toggle">
            {briefOpen ? '收起' : '展开详情'}
            <ChevronDown className="solo-chev" data-open={briefOpen || undefined} aria-hidden />
          </span>
        </button>
        <div ref={briefWrap} className="expand" data-open={briefOpen} inert={!briefOpen}>
          <div>
            <div className="solo-brief-body">
              <StewardHome ask={ask} suggestions={[]} markSeen={briefOpen} onSummary={setBrief} />
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
