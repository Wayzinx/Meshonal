import { Check, Gavel, PenLine, Undo2, Unplug } from 'lucide-react'
import type { EventPayloads } from '@meshonal/core'
import { fmtTime } from '../../../lib/format'
import { avgScore, issueCount, revisionsOf, type RoundView } from './review-rounds'

type Rework = EventPayloads['rework.started']
type Exhausted = EventPayloads['review.exhausted']

/** 打回原因：轮次用完 / 连续无进展；反馈取第一行。 */
export function reworkReason(rework?: Rework, exhausted?: Exhausted): string {
  const why = exhausted?.reason === 'author_cannot_fix' ? '作者无法修复且未补充参考材料，提前结束'
    : exhausted?.reason === 'no_progress' ? '连续无进展，提前结束' : `${exhausted?.rounds ?? ''}${exhausted ? ' 轮用完' : '轮次用完'}`
  const first = feedbackLine(rework?.feedback)
  return first ? `${why} · ${first}` : why
}

/**
 * 打回反馈的一行摘要。引擎写的是文本，首行就是"第几轮、几位评审、几个问题"的摘要，取第一行；
 * 旧运行存的是 JSON（{ round, records: [{ reviewer, summary, issues }] }），这时取第一个带问题的评审者"评审者：问题"。
 */
export function feedbackLine(feedback?: string): string | undefined {
  if (!feedback) return undefined
  const t = feedback.trim()
  if (t.startsWith('{')) {
    try {
      const v = JSON.parse(t) as { records?: Array<{ reviewer?: string; summary?: string; issues?: Array<{ description?: string }> }> }
      if (Array.isArray(v.records)) {
        const r = v.records.find((x) => x.issues?.length) ?? v.records[0]
        const what = r?.issues?.[0]?.description ?? r?.summary
        if (what) return r?.reviewer ? `${r.reviewer}：${what}` : what
      }
    } catch {
      // 不是 JSON：按文本处理
    }
  }
  return t.split('\n').find((l) => l.trim())
}

/**
 * 修订时间线：修订 → 轮次。每次打回重做开启一个新修订，修订之间断开，断点上写打回去哪、为什么。
 * 每轮是一个可选中的刻度（选中键是全局 seq），通过 / 要求修改用图标 + 文字区分，不只靠颜色。
 */
export function RoundTimeline({ views, maxRounds, reworks, exhausted, arbitrated, selected, onSelect, live }: {
  views: RoundView[]
  maxRounds: number
  reworks: Rework[]
  exhausted: Exhausted[]
  arbitrated: Set<number>
  selected: number
  onSelect: (seq: number) => void
  live: boolean
}) {
  const revisions = revisionsOf(views)
  const lastSeq = views[views.length - 1]?.seq
  return (
    <ol className="rv-timeline" aria-label="评审修订与轮次">
      {revisions.map((rev, i) => (
        <li key={rev.revision} className="rv-cycle">
          {i > 0 && <ReworkBreak rework={reworks[i - 1]} exhausted={exhausted[i - 1]} />}
          <div className="rv-cycle-body">
            <div className="rv-cycle-label">
              修订 <span className="num">{rev.revision}</span>
              {i === 0 && revisions.length === 1 ? '' : i === 0 ? ' · 首次评审' : ' · 打回后重做'}
            </div>
            <div className="rv-steps">
              {rev.rounds.map((v) => {
                const avg = avgScore(v.r)
                const issues = issueCount(v.r)
                const current = live && v.seq === lastSeq
                const stopped = !!v.r.stopReason
                return (
                  <button
                    key={v.seq}
                    type="button"
                    className={`rv-step ${v.r.passed ? 'pass' : 'fail'}${v.seq === selected ? ' selected' : ''}${current ? ' current' : ''}`}
                    aria-pressed={v.seq === selected}
                    onClick={() => onSelect(v.seq)}
                    title={`修订 ${v.revision} · 第 ${v.round} 轮 · 全局 #${v.seq}${v.r.records[0] ? ` · ${fmtTime(v.r.records[0].at)}` : ''}`}
                  >
                    <span className="rv-step-mark">{v.r.passed ? <Check strokeWidth={2.6} /> : <PenLine strokeWidth={2.4} />}</span>
                    <span className="rv-step-text">
                      <span className="rv-step-title">
                        第 <span className="num">{v.round}</span>
                        <span className="faint">/{maxRounds}</span> 轮<span className="rv-seq mono">#{v.seq}</span>
                      </span>
                      <span className="rv-step-sub">
                        {v.r.passed ? (issues ? '同意' : '无问题') : `${issues} 个问题`}
                        {avg !== undefined && <span className="num"> · {avg}</span>}
                        {arbitrated.has(v.seq) && (
                          <span className="rv-step-flag" title="评审者结论冲突，本轮由裁决者决定">
                            <Gavel /> 裁决
                          </span>
                        )}
                        {stopped && (
                          <span className="rv-step-flag" title={v.r.stopReason === 'author_cannot_fix' ? '作者无法修复重大问题且未补充参考材料，提前结束' : '重大问题连续无修复进展，提前结束'}>
                            <Unplug /> 早停
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </li>
      ))}
    </ol>
  )
}

function ReworkBreak({ rework, exhausted }: { rework?: Rework; exhausted?: Exhausted }) {
  const reason = reworkReason(rework, exhausted)
  return (
    <div className="rv-rework-step" title={rework?.feedback ?? reason}>
      <span className="rv-break" aria-hidden />
      <span className="rv-rework-step-main">
        <Undo2 strokeWidth={2.2} />
        打回 <span className="mono">{rework?.to ?? '上游'}</span>
      </span>
      <span className="rv-rework-step-why truncate">{reason}</span>
    </div>
  )
}
