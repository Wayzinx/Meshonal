import type { RequirementSummary } from '@meshonal/core'
import { waitWord } from '@meshonal/core/dispatch'
import { useMemberName } from '../api'
import { Avatar, StatusDot, useFlashRows, useStagger, vtName } from '../components/ui'
import { TierGlyph, TIER_LABEL } from '../components/tier-glyph'
import { LANE_LABEL, LaneTrack, cellsOf, currentCell } from '../components/viz'
import { fmtDateTime, fmtRelative } from '../lib/format'
import { navigate } from '../lib/router'
import { releaseLabel, requirementGroup } from '@meshonal/core/outcome'
import { REQ_PHASE, reqBusy, reqStatusMeta, type Tone } from '../lib/status'
import { RiskMark, type RiskIndex } from './requirements-risk'

/**
 * 流程走到哪的一句话：卡住时直接说卡在哪个节点；等人优先说"等你"；没跑过说"尚未运行"；全部跑完说"待验收"，不说"已完成"。
 * 最近一次运行是人终止的：说"已取消，可重新启动"，不说"失败"（停下是人的决定，下一步是重新启动）。
 */
export function currentText(r: RequirementSummary): { text: string; tone?: 'waiting' | 'running' | 'failed' | 'success' } {
  if (r.recentRuns?.find((x) => x.runId === r.latestRunId)?.status === 'cancelled') return { text: '已取消，可重新启动' }
  const stuck = r.outcome?.stuck?.title
  if (r.outcome?.flow === 'interrupted') return { text: stuck ? `停在「${stuck}」，可继续运行` : '已中断，可继续运行', tone: 'waiting' }
  if (r.outcome?.flow === 'blocked' && stuck) return { text: `卡在「${stuck}」`, tone: 'failed' }
  if (r.current?.waiting) return { text: `「${r.current.title}」${waitWord(r.current.waiting)}`, ...(r.current.waiting.kind === 'recovery' ? { tone: 'waiting' } : {}) }
  if (!r.stages.length) return { text: r.latestRunId ? '未分阶段' : '尚未运行' }
  const cells = cellsOf(r.stages)
  const cur = currentCell(cells)
  if (!cur) {
    return r.status === 'delivered' ? { text: REQ_PHASE.delivered.label, tone: 'success' } : { text: REQ_PHASE.review.label, tone: 'waiting' }
  }
  if (cur.status === 'waiting') return { text: `${cur.label} · 等你`, tone: 'waiting' }
  if (cur.status === 'running') return { text: `${cur.label} · ${LANE_LABEL.running}`, tone: 'running' }
  if (cur.status === 'failed') return { text: `${cur.label} · 失败`, tone: 'failed' }
  return { text: `下一步：${cur.label}` }
}

interface Fact {
  label: string
  value: string
  tone?: Extract<Tone, 'success' | 'waiting' | 'failed'>
  title?: string
}

/** 验收到哪、能不能准出：没写标准、还没有结论的不占位置。 */
export function conclusionsOf(r: RequirementSummary): Fact[] {
  const { acceptance, release } = r.outcome ?? {}
  const facts: Fact[] = []
  if (acceptance?.status === 'accepted') facts.push({ label: '验收', value: '通过', tone: 'success' })
  else if (acceptance?.total) facts.push({ label: '验收', value: `${acceptance.met}/${acceptance.total}`, title: `${acceptance.total} 条验收标准里 ${acceptance.met} 条有证据` })
  if (release) facts.push({ label: '准出', value: releaseLabel(release), tone: release.verdict === 'pass' ? 'success' : release.verdict === 'conditional' ? 'waiting' : 'failed', title: [release.reason, release.blockers?.length ? `${release.blockers.length} 项阻塞` : ''].filter(Boolean).join('\n') })
  return facts
}

/** 表格里的阶段格：泳道在上、当前一句话在下，列再窄也不截成"研.."。 */
export function StageCell({ r }: { r: RequirementSummary }) {
  const release = requirementGroup(r) === 'review' ? r.outcome?.release : undefined
  const now = currentText(r)
  const cur = { text: [now.text, release && releaseLabel(release)].filter(Boolean).join(' · '), tone: release?.verdict === 'blocked' ? 'failed' as const : now.tone }
  return (
    <span className="stage-cell">
      {r.stages.length > 0 && <LaneTrack cells={cellsOf(r.stages)} size="sm" />}
      <span className="rl-cur truncate" data-tone={cur.tone} title={cur.text}>
        {cur.text}
      </span>
    </span>
  )
}

/**
 * 交付泳道（docs/design/24）：一需求一行，格子 = 流水线阶段，状态只来自运行事件。
 * 宽容器三列（标题 | 泳道 + 走到哪 | 验收与准出），各行共用列宽（subgrid），右侧内容多少不同也不会把泳道推歪；
 * 窄容器（停靠面板打开时）泳道换到标题下面，任何宽度都不挤标题。
 */
export function RequirementLanes({ rows, risks }: { rows: RequirementSummary[]; risks?: RiskIndex }) {
  const st = useStagger(rows.length)
  const flash = useFlashRows(rows.map((r) => r.id))
  const nameOf = useMemberName()
  return (
    <div className="req-lanes-box">
      <ul className="req-lanes">
        {rows.map((r, i) => {
          const cur = currentText(r)
          const open = () => navigate(`/req/${r.id}`)
          return (
            <li
              key={r.id}
              data-steward-anchor={r.id}
              className={`req-lane ${st(i).className ?? ''} ${flash(r.id)}`}
              style={st(i).style}
              role="link"
              tabIndex={0}
              aria-label={[r.id, r.title, reqStatusMeta(r).label, cur.text, ...conclusionsOf(r).map((f) => `${f.label}${f.value}`)].join('，')}
              onClick={open}
              onKeyDown={(e) => e.key === 'Enter' && open()}
            >
              <span className="rl-main">
                <span className="rl-title-row">
                  <StatusDot
                    tone={reqBusy(r) ? 'running' : reqStatusMeta(r).tone}
                    pulse={reqBusy(r)}
                  />
                  <span className="rl-title" style={{ viewTransitionName: vtName('req', r.id) }}>
                    {r.title}
                  </span>
                  <RiskMark risks={risks?.get(r.id)} reqId={r.id} />
                </span>
                <span className="rl-meta">
                  <span className="mono rl-id">{r.id}</span>
                  {r.tier && (
                    <span className="rl-tier" title={`${TIER_LABEL[r.tier].title}：${TIER_LABEL[r.tier].hint}`}>
                      <TierGlyph tier={r.tier} size={11} label={false} />
                      {r.tier}
                    </span>
                  )}
                  {r.owner && (
                    <span className="rl-owner" title={nameOf(r.owner)}>
                      <Avatar name={nameOf(r.owner)} id={r.owner} size={14} />
                      <span className="truncate">{nameOf(r.owner)}</span>
                    </span>
                  )}
                  <span className="rl-time" title={fmtDateTime(r.updatedAt)}>
                    {fmtRelative(r.updatedAt)}
                  </span>
                </span>
              </span>
              <span className="rl-progress">
                {r.stages.length > 0 && <LaneTrack cells={cellsOf(r.stages)} />}
                <span className="rl-cur" data-tone={cur.tone}>
                  {cur.text}
                </span>
              </span>
              <span className="rl-side">
                {conclusionsOf(r).map((f) => (
                  <span key={f.label} className="rl-fact" data-tone={f.tone} title={f.title || undefined}>
                    {f.label} <b className="num">{f.value}</b>
                  </span>
                ))}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
