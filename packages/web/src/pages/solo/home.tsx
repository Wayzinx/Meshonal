import { ArrowUpRight, CircleCheck } from 'lucide-react'
import type { StewardContextRef, StewardPick } from '@meshonal/core'
import { personalSteward } from '../../lib/space'
import { useAsync } from '../../api'
import { Bee } from '../../components/mascot'
import { useEntityFocus } from '../../components/steward/focus'
import { LaneTrack } from '../../components/viz'
import { EmptyState, Skeleton, useStagger } from '../../components/ui'
import { StewardHome } from '../steward/home'
import { TonePill } from './entity/shared'

const greeting = () => {
  const h = new Date().getHours()
  return h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 13 ? '中午好' : h < 18 ? '下午好' : '晚上好'
}

/** 输入框上方：打招呼的节拍蜂 + 一句话。总管说清是哪个空间、谁看得到；管家说清能做什么（docs/design/46 §2）。 */
export function SoloHero() {
  const shared = !personalSteward(location.pathname)
  const space = useAsync((ds) => (shared ? ds.space().then((s) => s.name) : Promise.resolve(undefined)), [shared])
  return (
    <div className="solo-hello">
      <Bee className="solo-hello-bee" state="greet" size={96} interactive follow label={shared ? '总管' : '管家'} />
      <h1>{shared ? (space.data ? `${space.data} 的总管` : '总管') : `${greeting()}，有什么要我做的？`}</h1>
      <p className="faint">{shared ? '和总管讨论需求、查看进度。空间成员都可以查看并接着聊。' : '我是你的管家：跨空间查进度、处理等你决定的事。这里的会话其他成员看不到。'}</p>
    </div>
  )
}

const QUICK = ['今天有什么进展', '哪些运行失败了', '谁卡住了', '研发用的什么模型']

function PickCard({ p, onOpen, style, className, lead }: { p: StewardPick; onOpen: (p: StewardPick) => void; style?: React.CSSProperties; className?: string; lead?: boolean }) {
  const s = p.snapshot
  if (lead) {
    return (
      <button type="button" className={`ent ent-mini solo-pick-lead pressable${className ? ` ${className}` : ''}`} style={style} onClick={() => onOpen(p)}>
        <span className="solo-lead-main">
          <span className="ent-head">
            <TonePill tone={s.tone} />
            <span className="ent-space">{p.ref.spaceId}</span>
            <span className="ent-id mono">{p.ref.id}</span>
          </span>
          <b className="ent-title truncate">{s.title}</b>
          <span className="ent-note truncate">
            {s.status}
            {p.why && p.reason !== 'waiting' ? ` · ${p.why}` : ''}
          </span>
        </span>
        <span className="solo-lead-side">
          {s.stages && s.stages.length > 0 && <LaneTrack size="sm" cells={s.stages.map((x, i) => ({ key: `${i}`, label: x.label, status: x.status }))} />}
          <span className="solo-lead-go">
            查看
            <ArrowUpRight aria-hidden />
          </span>
        </span>
      </button>
    )
  }
  return (
    <button type="button" className={`ent ent-mini pressable${className ? ` ${className}` : ''}`} style={style} onClick={() => onOpen(p)}>
      <span className="ent-head">
        <span className="ent-space">{p.ref.spaceId}</span>
        <span className="ent-id mono">{p.ref.id}</span>
        <span className="ent-gap" />
        <TonePill tone={s.tone} />
      </span>
      <b className="ent-title truncate">{s.title}</b>
      {s.stages && s.stages.length > 0 && <LaneTrack size="sm" cells={s.stages.map((x, i) => ({ key: `${i}`, label: x.label, status: x.status }))} />}
      <span className="ent-note truncate">
        {s.status}
        {p.why && p.reason !== 'waiting' ? ` · ${p.why}` : ''}
      </span>
    </button>
  )
}

/**
 * 输入框下方：短建议、"你可能想看"（服务端按等你 > 失败 > 有风险 > 刚变化 > 在跑挑）、今天的汇报与风险。
 * 点一张需求卡：右侧立刻展开它，同时开会话问它到哪了。
 */
export function SoloHome({ ask }: { ask: (text: string, ctx?: StewardContextRef[]) => void }) {
  const picks = useAsync((ds) => ds.stewardPicks(6), [])
  const focus = useEntityFocus()
  const waiting = (picks.data ?? []).filter((p) => p.reason === 'waiting').length
  const st = useStagger(picks.data?.length ?? 0)
  const open = (p: StewardPick) => {
    focus?.open({ ref: p.ref })
    ask(`${p.ref.id} ${p.snapshot.title} 现在到哪了？`, [p.ref])
  }
  return (
    <div className="solo-home">
      <div className="suggest-row solo-chips" aria-label="可以这样问">
        {waiting > 0 && (
          <button type="button" className="suggest-chip pressable" onClick={() => ask('有哪些等我决定的事？')}>
            等我决定的<b className="num">{waiting}</b>
          </button>
        )}
        {QUICK.map((q) => (
          <button key={q} type="button" className="suggest-chip pressable" onClick={() => ask(q)}>
            {q}
          </button>
        ))}
      </div>

      <section className="solo-sec" aria-label="你可能想看">
        <h2 className="solo-sec-h">
          你可能想看
          <span className="faint">按等你、失败、有风险、刚变化排</span>
        </h2>
        {picks.error && !picks.data ? (
          <p className="faint">{picks.error.message}</p>
        ) : !picks.data ? (
          <div className="solo-picks-stack">
            <Skeleton h={82} r={12} />
            <div className="solo-picks">
              {[0, 1].map((i) => (
                <Skeleton key={i} h={108} r={12} />
              ))}
            </div>
          </div>
        ) : picks.data.length === 0 ? (
          <EmptyState compact icon={CircleCheck} title="没有等你、失败或刚变化的需求" body="直接问吧，或 @ 一个需求、运行、节点。" />
        ) : (
          (() => {
            const first = picks.data[0]
            const hasLead = picks.data.length >= 2 && first && (first.reason === 'waiting' || first.reason === 'failed')
            const rest = hasLead ? picks.data.slice(1, 5) : picks.data.slice(0, 4)
            return (
              <div className="solo-picks-stack">
                {hasLead && first && (
                  <PickCard key={`${first.ref.spaceId}/${first.ref.id}`} p={first} onOpen={open} style={st(0).style} className={st(0).className} lead />
                )}
                <div className="solo-picks">
                  {rest.map((p, i) => {
                    const s = st(hasLead ? i + 1 : i)
                    return <PickCard key={`${p.ref.spaceId}/${p.ref.id}`} p={p} onOpen={open} style={s.style} className={s.className} />
                  })}
                </div>
              </div>
            )
          })()
        )}
      </section>

      <section className="solo-sec" aria-label="今天">
        <h2 className="solo-sec-h">
          今天
          <span className="faint">汇报与风险</span>
        </h2>
        <StewardHome ask={ask} suggestions={[]} />
      </section>
    </div>
  )
}
