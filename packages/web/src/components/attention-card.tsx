import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ArrowUpRight, Check, ChevronRight, Clock, CornerDownLeft, FileClock, Gauge, GitBranch, History, Lightbulb, LoaderCircle, MessageSquareText, PencilLine, RefreshCcwDot, ShieldAlert, TriangleAlert, Undo2, UserRound, UserRoundCheck, Workflow, X } from 'lucide-react'
import type { AttentionItem, AttentionTraceStep } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../api'
import { actorName, fmtDuration, fmtRelative, fmtTokens, tidyText } from '../lib/format'
import { prefersReducedMotion, useLastDefined } from '../lib/motion'
import { Link, navigate, useSpaceHref } from '../lib/router'
import { NODE_STATUS, toneVar } from '../lib/status'
import { answerOutcome } from './attention-outcome'
import { ResumeWhenLine } from './resume-when'
import { TimeboxBar } from './timebox'
import { Dialog, toast } from './ui'
import './attention-card.css'

const FORM_META = {
  approve: { label: '审批', icon: UserRoundCheck },
  answer: { label: '回答', icon: MessageSquareText },
  choice: { label: '裁决', icon: ShieldAlert },
} as const

/** 引擎产生的待办类别（预算、重复失败、改档、流程变更）优先于表单类型显示。 */
const KIND_META = {
  budget: { label: '预算', icon: Gauge },
  retry: { label: '重复失败', icon: RefreshCcwDot },
  route: { label: '改档', icon: GitBranch },
  workflow_change: { label: '流程变更', icon: Workflow },
  assumption: { label: '待确认假设', icon: Lightbulb },
} as const

/** 待办的类别标签：引擎类别优先，否则按表单类型。 */
export const attentionMeta = (item: AttentionItem) => (item.kind && item.kind !== 'node' ? KIND_META[item.kind] : undefined) ?? FORM_META[item.form]

const artifactHref = (r: NonNullable<AttentionItem['boundTo']>[number]) => `/req/${r.workspace}?tab=artifacts&path=${encodeURIComponent(r.path)}${r.version ? `&v=${r.version}` : ''}`

/** 职责无人承担、已兜底转给需求负责人时的说明。 */
export interface AssigneeFallback {
  duty: string
  ownerName: string
}

const PRIORITY_DIRS = ['reports', 'test-plan', 'spec', 'decisions', 'reviews', 'evidence', 'cases', 'inputs']
const BOUND_INLINE_LIMIT = 4

function groupBoundLocal(bound: NonNullable<AttentionItem['boundTo']>) {
  const map = new Map<string, NonNullable<AttentionItem['boundTo']>>()
  for (const r of bound) {
    const slash = r.path.indexOf('/')
    const dir = slash > 0 ? r.path.slice(0, slash) : '.'
    const list = map.get(dir) ?? []
    list.push(r)
    map.set(dir, list)
  }
  const rank = (dir: string) => {
    const i = PRIORITY_DIRS.indexOf(dir)
    return i >= 0 ? i : PRIORITY_DIRS.length + 1
  }
  return [...map.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
}

/** 派给谁（职责 → 成员）与分组折叠后的产物版本；避免 170+ 输入文件淹没待办卡。 */
function AttentionContext({ item, answered, fallback }: { item: AttentionItem; answered: boolean; fallback?: AssigneeFallback }) {
  const [showAllBound, setShowAllBound] = useState(false)
  const bound = item.boundTo ?? []
  const assignees = item.assignees ?? []
  if (!assignees.length && !item.owner && !bound.length) return null
  const grouped = groupBoundLocal(bound)
  const ordered = grouped.flatMap(([, list]) => list)
  const topBound = ordered.slice(0, BOUND_INLINE_LIMIT)
  const hiddenCount = Math.max(0, bound.length - topBound.length)
  return (
    <>
      <div className="att-ctx">
        {(assignees.length > 0 || item.owner) && (
          <span className="att-ctx-item" title={item.owner ? `节点职责 ${item.owner}，按空间成员的职责标签派发` : undefined}>
            <UserRound />
            <span className="faint">派给</span>
            {assignees.length ? (
              <span className="att-assignees">{assignees.join('、')}</span>
            ) : fallback ? (
              <span className="att-assignees att-fallback">
                无人承担 <span className="mono">{fallback.duty}</span> → 已转给负责人 {fallback.ownerName}
              </span>
            ) : (
              <span className="faint">还没有成员承担此职责</span>
            )}
            {item.owner && <span className="att-duty mono">{item.owner}</span>}
          </span>
        )}
        {bound.length > 0 && (
          <span className="att-ctx-item">
            <FileClock />
            <span className="faint">{answered ? '审批时看到' : '审批对象'}</span>
            {topBound.map((r) => (
              <Link key={r.path} to={artifactHref(r)} className="att-bound mono" title={`${r.workspace} · ${r.path}${r.version ? ` 第 ${r.version} 版` : ''}`}>
                {r.path}
                {r.version !== undefined && <span className="num">@v{r.version}</span>}
              </Link>
            ))}
            {hiddenCount > 0 && (
              <button type="button" className="att-bound-toggle pressable" onClick={() => setShowAllBound((v) => !v)} aria-expanded={showAllBound}>
                <ChevronRight className="att-bound-chev" aria-hidden />
                {showAllBound ? '收起文件清单' : `其余 ${hiddenCount} 个文件（共 ${grouped.length} 组）`}
              </button>
            )}
          </span>
        )}
      </div>
      {hiddenCount > 0 && (
        <div className="expand" data-open={showAllBound}>
          <div inert={!showAllBound || undefined}>
            <div className="att-bound-drawer">
              {grouped.map(([dir, list]) => (
                <div key={dir} className="att-bound-group">
                  <div className="att-bound-dir mono">
                    {dir === '.' ? '根目录' : `${dir}/`} <span className="faint">({list.length})</span>
                  </div>
                  <div className="att-bound-chips">
                    {list.slice(0, 24).map((r) => (
                      <Link key={r.path} to={artifactHref(r)} className="att-bound mono" title={r.path}>
                        {dir === '.' ? r.path : r.path.slice(dir.length + 1)}
                        {r.version !== undefined && <span className="num">@v{r.version}</span>}
                      </Link>
                    ))}
                    {list.length > 24 && <span className="faint mono">…还有 {list.length - 24} 个</span>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {item.stale && (
        <div className="att-stale" role="note">
          <History />
          <span>
            <b>审批对象已更新</b>
            <span className="att-stale-sub">{answered ? '这次确认针对的是旧版本，已过期；下游会按 stale 规则重跑。' : '上面的版本之后又有新版本，处理前请先看最新内容；提交时绑定最新版本。'}</span>
          </span>
          {bound[0] && (
            <Link to={`/req/${bound[0].workspace}?tab=artifacts&path=${encodeURIComponent(bound[0].path)}`} className="att-stale-link">
              看最新版本
              <ArrowUpRight />
            </Link>
          )}
        </div>
      )}
    </>
  )
}

/** 待办卡内嵌的 Agent 接力轨迹 + 卡点诊断条：让用户在待办页就能一眼看穿上游卡在哪、点完后下一步跑什么。 */
function AttentionTraceStrip({ item }: { item: AttentionItem }) {
  const ctx = item.traceContext
  const [pickedId, setPickedId] = useState<string | null>(null)
  if (!ctx || (!ctx.chain.length && !ctx.bottleneck)) return null
  const picked: AttentionTraceStep | undefined = ctx.chain.find((s) => s.nodeId === pickedId)
  const shownPicked = useLastDefined(picked)
  return (
    <div className="att-trace">
      <div className="att-trace-head">
        <span className="att-trace-title">
          <Lightbulb />
          Agent 接力轨迹
        </span>
        {ctx.activeMs > 0 && (
          <span className="att-trace-stat mono num" title="有效执行时长 / 人工等待时长">
            <Clock />
            执行 {fmtDuration(ctx.activeMs)}
            {ctx.waitMs > 0 && <> · 等待 {fmtDuration(ctx.waitMs)}</>}
          </span>
        )}
        {ctx.totalTokens > 0 && <span className="att-trace-stat mono num">{fmtTokens(ctx.totalTokens)} tok</span>}
        {ctx.fallbackCount > 0 && <span className="att-trace-stat is-warn mono num">换 harness ×{ctx.fallbackCount}</span>}
        <span style={{ flex: 1 }} />
        <Link to={`/run/${item.runId}?view=trace`} className="att-trace-open">
          完整轨迹
          <ArrowUpRight />
        </Link>
      </div>
      {ctx.bottleneck && (
        <div className={`att-bottleneck is-${ctx.bottleneck.severity}`}>
          <TriangleAlert />
          <span className="att-bottleneck-node mono">{ctx.bottleneck.nodeId}</span>
          <span className="att-bottleneck-msg">{ctx.bottleneck.summary}</span>
        </div>
      )}
      {ctx.chain.length > 0 && (
        <div className="att-chain" role="list" aria-label="上游 Agent 接力链">
          {ctx.chain.map((step, idx) => {
            const st = NODE_STATUS[step.status]
            const active = pickedId === step.nodeId
            const hasIssue = Boolean(step.error || (step.fallbackCount ?? 0) > 0)
            return (
              <span key={step.nodeId} className="att-chain-entry" role="listitem">
                {idx > 0 && <ArrowRight className="att-chain-arrow" />}
                <button
                  type="button"
                  className={`att-step pressable${step.current ? ' is-current' : ''}${active ? ' is-picked' : ''}${hasIssue ? ' has-issue' : ''}`}
                  aria-pressed={active}
                  onClick={() => setPickedId(active ? null : step.nodeId)}
                  title={`${step.title} (${step.nodeId}) · ${st.label}${step.error ? `\n错误：${step.error}` : ''}`}
                >
                  <i className="att-step-dot" style={{ background: toneVar(st.tone) }} />
                  <span className="att-step-name">{step.title.length > 14 ? `${step.title.slice(0, 13)}…` : step.title}</span>
                  {step.harness && <span className="att-step-meta mono">{step.harness}</span>}
                  {step.activeMs ? <span className="att-step-meta mono num">{fmtDuration(step.activeMs)}</span> : null}
                  {step.reviewRounds && step.reviewRounds > 1 ? <span className="att-step-tag mono">R{step.reviewRounds}</span> : null}
                  {(step.fallbackCount ?? 0) > 0 && <span className="att-step-tag is-warn mono">换×{step.fallbackCount}</span>}
                </button>
              </span>
            )
          })}
          {ctx.nextNodes.length > 0 && (
            <span className="att-chain-entry att-chain-next" title="处理完成后将自动推进到下游节点">
              <ArrowRight className="att-chain-arrow" />
              <span className="att-next-pill">
                下一步：{ctx.nextNodes.map((n) => n.title).join('、')}
              </span>
            </span>
          )}
        </div>
      )}
      <div className="expand" data-open={Boolean(picked)}>
        <div inert={!picked || undefined}>
          {shownPicked && (
            <div className="att-step-detail">
              <div className="att-step-detail-head">
                <b>{shownPicked.title}</b>
                <span className="mono faint">{shownPicked.nodeId}</span>
                {shownPicked.role && <span className="att-duty mono">{shownPicked.role}</span>}
                {shownPicked.harness && <span className="att-duty mono">{shownPicked.harness}</span>}
                {shownPicked.tokens ? <span className="mono faint num">{fmtTokens(shownPicked.tokens)} tok</span> : null}
                <span style={{ flex: 1 }} />
                <Link to={`/run/${item.runId}?node=${encodeURIComponent(shownPicked.nodeId)}&dtab=trace`} className="att-trace-open">
                  看该节点 Trace
                  <ArrowUpRight />
                </Link>
              </div>
              {shownPicked.error && <div className="att-step-err">{shownPicked.error}</div>}
              {shownPicked.summary && <div className="att-step-summary">{shownPicked.summary}</div>}
              {!shownPicked.error && !shownPicked.summary && <div className="faint">该步骤暂无摘要，可点右侧打开节点 Trace 查看每步工具调用。</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function answerLabel(item: AttentionItem): string {
  if (item.kind === 'assumption') return item.answer === item.assumption ? '已确认假设' : '已改答'
  if (item.handedBack) return '已按假设交还'
  if (item.decision === 'approve') return '已通过'
  if (item.decision === 'reject') return '已打回'
  if (item.decision === 'choice') return '已裁决'
  return item.decision ?? '已回答'
}

/**
 * 待确认假设（docs/design/26 §3）：没等到回答，系统按提问方给的假设作答并继续了。
 * 人确认（回答 = 假设原文）或改答；改答会让这个节点与依赖它的节点过期，需要恢复运行后重跑。
 */
function AssumptionBody({ item, busy, busyAction, compact, onSubmit }: { item: AttentionItem; busy: boolean; busyAction: string | null; compact?: boolean; onSubmit: (body: { answer: string }, label: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(item.assumption ?? '')
  const changed = text.trim() && text.trim() !== item.assumption
  if (!editing)
    return (
      <div className="att-actions view-fade">
        <button className="btn btn-sm btn-primary" disabled={busy || !item.assumption} aria-busy={busyAction === '已确认假设' || undefined} onClick={() => onSubmit({ answer: item.assumption! }, '已确认假设')}>
          {busyAction === '已确认假设' ? <LoaderCircle className="spin" aria-hidden /> : <Check />}
          确认假设
        </button>
        <button className="btn btn-sm" disabled={busy} onClick={() => setEditing(true)}>
          <PencilLine />
          改答
        </button>
      </div>
    )
  return (
    <div className="att-body view-fade">
      <textarea className="textarea" rows={compact ? 2 : 3} value={text} onChange={(e) => setText(e.target.value)} autoFocus aria-label="改答内容" />
      <p className="att-warn">
        <TriangleAlert />
        <span>
          改答后 <span className="mono">{item.nodeId}</span> 与依赖它的节点会标为过期，需要在运行页恢复运行后重跑。
        </span>
      </p>
      <div className="att-actions end">
        <button className="btn btn-sm" disabled={busy} onClick={() => (setEditing(false), setText(item.assumption ?? ''))}>
          取消
        </button>
        <button className="btn btn-sm btn-primary" disabled={busy || !changed} aria-busy={busyAction === '已改答' || undefined} onClick={() => onSubmit({ answer: text.trim() }, '已改答')}>
          {busyAction === '已改答' ? <LoaderCircle className="spin" aria-hidden /> : <CornerDownLeft />}
          提交改答
        </button>
      </div>
    </div>
  )
}

/** 原问题与交还时间：从被按假设作答的原待办取。 */
function AssumptionOrigin({ item }: { item: AttentionItem }) {
  const q = useAsync((s) => (item.assumedFor ? s.attention().then((l) => l.find((a) => a.requestId === item.assumedFor)) : Promise.resolve(undefined)), [item.assumedFor ?? ''])
  const origin = q.data
  return (
    <>
      {origin && (
        <p className="att-ask">
          <span className="att-label">原问题</span>
          {tidyText(origin.ask)}
        </p>
      )}
      <p className="att-assume">
        <Lightbulb />
        <span>
          <b>{item.answeredAt ? '当时按的假设：' : '系统按这个假设推进了：'}</b>
          {item.assumption}
        </span>
      </p>
      {origin?.answeredAt && (
        <p className="att-handback faint">
          <Undo2 />
          {fmtRelative(origin.answeredAt)}没等到回答，按假设交还给 Agent
          {origin.remindedAt?.length ? `（之前提醒过 ${origin.remindedAt.length} 次）` : ''}
        </p>
      )}
    </>
  )
}

const LONG_ASK = 360
const RESOLVE_HOLD_MS = 380
const COLLAPSE_EXIT_MS = 260

/** 确认动效描边图标：pathLength=1 让 CSS stroke-dashoffset 精确顺滑绘出对勾或叉号。 */
function ResolveGlyph({ tone }: { tone: 'success' | 'failed' }) {
  return (
    <svg className="att-resolve-svg settle-icon-draw" viewBox="0 0 16 16" fill="none" aria-hidden>
      {tone === 'failed' ? (
        <>
          <path d="M4.5 4.5L11.5 11.5" pathLength={1} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          <path d="M11.5 4.5L4.5 11.5" pathLength={1} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
        </>
      ) : (
        <path d="M3.2 8.4L6.5 11.6L12.8 4.8" pathLength={1} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  )
}

interface ResolvedStamp {
  tone: 'success' | 'failed'
  label: string
  detail: string
}

/** 一条待办：审批 / 回答 / 选择，可以直接在卡片里处理。 */
export function AttentionCard({
  item,
  reqTitle,
  compact,
  fallback,
  collapseOnResolve = false,
  onWillResolve,
  onStartExit,
  onFinishResolve,
}: {
  item: AttentionItem
  reqTitle?: string
  compact?: boolean
  fallback?: AssigneeFallback
  /** 待处理列表场景为 true：确认后先播描边印章再平滑折叠离场，避免卡片 0ms 消失。 */
  collapseOnResolve?: boolean
  onWillResolve?: (requestId: string) => void
  onStartExit?: (requestId: string) => void
  onFinishResolve?: (requestId: string, failed?: boolean) => void
}) {
  const ds = useSource()
  const at = useSpaceHref()
  const [text, setText] = useState('')
  const [choice, setChoice] = useState<string | undefined>()
  const [confirm, setConfirm] = useState<'reject' | 'stop'>()
  const [busy, setBusy] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [resolved, setResolved] = useState<ResolvedStamp | null>(null)
  const [exiting, setExiting] = useState(false)
  const [open, setOpen] = useState(!compact)
  const [full, setFull] = useState(false)
  const timersRef = useRef<number[]>([])

  useEffect(() => {
    return () => {
      for (const t of timersRef.current) window.clearTimeout(t)
      timersRef.current = []
    }
  }, [])

  // 长提问（例如门禁明细）先收成几行，要看再展开，免得一张卡片占满整屏
  const ask = tidyText(item.ask)
  const long = !compact && (ask.length > LONG_ASK || ask.split('\n').length > 6)
  const meta = attentionMeta(item)
  const Icon = meta.icon
  const answered = Boolean(item.answeredAt)

  async function submit(body: { decision?: string; answer?: string; note?: string }, label: string) {
    if (busy || resolved || answered) return
    if (ds.mock) {
      toast('只读示例，未提交决定', { body: `真实提交后的示例反馈为「${answerOutcome(item, body).body}」` })
      return
    }
    setBusy(true)
    setBusyAction(label)
    onWillResolve?.(item.requestId)
    try {
      await ds.answer(item.requestId, body)
      let detail = '处理完成，流水线继续推进'
      let stampTone: 'success' | 'failed' = body.decision === 'reject' ? 'failed' : 'success'
      if (label === '已改答') {
        detail = '该节点与下游已标为过期，恢复运行后按新答复重跑'
        toast(`${label}：${item.requirementId} · ${item.nodeId}`, {
          body: '这个节点与依赖它的节点已标为过期，恢复运行后会按新的回答重跑。',
          action: { label: '去运行页', onClick: () => navigate(at(`/run/${item.runId}?node=${encodeURIComponent(item.nodeId)}`)) },
        })
      } else if (label === '已确认假设' || ds.mock) {
        detail = ds.mock ? '演示数据已记入审计日志' : '假设已确认，运行照常继续'
        toast(`${label}：${item.requirementId} · ${item.nodeId}`, { body: ds.mock ? '演示数据：已记入本页内存中的审计日志。' : '假设已确认，运行照常继续。', tone: 'success' })
      } else {
        const outcome = answerOutcome(item, body)
        detail = outcome.body
        if (outcome.tone === 'failed') stampTone = 'failed'
        toast(`${label}：${item.requirementId} · ${item.nodeId}`, {
          body: outcome.body,
          tone: outcome.tone,
          action: outcome.stopped
            ? { label: '去需求页', onClick: () => navigate(at(`/req/${item.requirementId}`)) }
            : { label: '查看推进轨迹', onClick: () => navigate(at(`/run/${item.runId}?view=trace`)) },
        })
      }

      // 先在原地展示确认描边印章，再按场景平滑折叠离场或原地落定，避免卡片瞬间消失
      setResolved({ tone: stampTone, label, detail })
      setBusy(false)
      setBusyAction(null)
      const reduced = prefersReducedMotion()
      if (collapseOnResolve) {
        const holdMs = reduced ? 90 : RESOLVE_HOLD_MS
        const exitMs = reduced ? 60 : COLLAPSE_EXIT_MS
        const t1 = window.setTimeout(() => {
          setExiting(true)
          onStartExit?.(item.requestId)
        }, holdMs)
        const t2 = window.setTimeout(() => {
          onFinishResolve?.(item.requestId)
          invalidate()
        }, holdMs + exitMs)
        timersRef.current.push(t1, t2)
      } else {
        const t = window.setTimeout(() => {
          onFinishResolve?.(item.requestId)
          invalidate()
        }, reduced ? 80 : 300)
        timersRef.current.push(t)
      }
    } catch (e) {
      toast('提交失败', { body: (e as Error).message, tone: 'failed' })
      // 失败也要刷新：服务端可能已记下回答（如审批通过但应用失败），不刷新卡片会一直留着按钮让人反复点。
      onFinishResolve?.(item.requestId, true)
      invalidate()
      setBusy(false)
      setBusyAction(null)
    }
  }

  return (
    <div className="collapse-exit att-card-shell" data-exiting={exiting || undefined}>
      <div>
        <div
          data-steward-anchor={`${item.requestId} ${item.requirementId}`}
          data-resolve-tone={resolved?.tone}
          className={`att-card${compact ? ' compact' : ''}${answered ? ' answered' : ''}${item.stale ? ' stale' : ''}${resolved ? ' is-resolved' : ''}`}
        >
          <div className="att-head">
            <span className="att-form">
              <Icon />
              {meta.label}
            </span>
            <Link to={`/req/${item.requirementId}`} className="att-req mono">
              {item.requirementId}
            </Link>
            {reqTitle && <span className="att-req-title truncate">{reqTitle}</span>}
            <span style={{ flex: 1 }} />
            {item.stale && (
              <span className="att-stale-chip" title="审批对象之后有新版本">
                <History />
                已过期
              </span>
            )}
            <span className="att-time" title={item.createdAt}>
              {fmtRelative(item.createdAt)}
            </span>
          </div>
          {item.kind === 'assumption' ? (
            <AssumptionOrigin item={item} />
          ) : (
            <>
              <p className={`att-ask${long ? (full ? ' full' : ' clamped') : ''}`}>{long && !full ? ask.slice(0, LONG_ASK * 3) : ask}</p>
              {long && (
                <button type="button" className="att-more pressable" aria-expanded={full} onClick={() => setFull((x) => !x)}>
                  {full ? '收起' : '展开全文'}
                </button>
              )}
            </>
          )}
          <div className="att-node">
            <Link to={`/run/${item.runId}?node=${encodeURIComponent(item.nodeId)}&dtab=trace`} className="att-node-link">
              <span className="mono">{item.nodeId}</span>
              <ArrowUpRight />
            </Link>
            <span className="faint mono">{item.runId}</span>
          </div>
          {!compact && <AttentionTraceStrip item={item} />}
          <AttentionContext item={item} answered={answered} fallback={fallback} />
          {!answered && !resolved && item.resumeWhen && <ResumeWhenLine when={item.resumeWhen} check={item.resumeCheck} compact={compact} />}
          {!answered && !resolved && item.timebox && item.kind !== 'assumption' && <TimeboxBar createdAt={item.createdAt} timebox={item.timebox} assumption={item.assumption} form={item.form} remindedAt={item.remindedAt} compact={compact} />}

          {resolved ? (
            <div className={`att-resolve-banner settle-stamp is-${resolved.tone}`} role="status" aria-live="polite">
              <span className="att-resolve-badge">
                <ResolveGlyph tone={resolved.tone} />
              </span>
              <span className="att-resolve-label">{resolved.label}</span>
              <span className="att-resolve-detail truncate">{resolved.detail}</span>
            </div>
          ) : answered ? (
            <div className={`att-result settle-stamp${item.handedBack ? ' is-back' : ''}`}>
              {item.handedBack ? <Undo2 /> : <Check />}
              <span title={item.answer}>
                {answerLabel(item)}
                {item.answer && <span className="faint"> · {item.answer}</span>}
                {item.note && <span className="faint" title={item.note}> · 备注：{item.note}</span>}
              </span>
              <span className="faint" style={{ marginLeft: 'auto' }}>
                {item.answeredBy && <span className="mono">{actorName(item.answeredBy)} · </span>}
                {fmtRelative(item.answeredAt)}
              </span>
            </div>
          ) : item.kind === 'assumption' ? (
            <AssumptionBody item={item} busy={busy} busyAction={busyAction} compact={compact} onSubmit={submit} />
          ) : item.form === 'approve' ? (
            <div className="att-actions">
              {!compact && <input className="input" placeholder="意见（可选，进审计）" value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />}
              <button className="btn btn-sm btn-primary" disabled={busy} aria-busy={busyAction === '已通过' || undefined} onClick={() => submit({ decision: 'approve', answer: text || undefined }, '已通过')}>
                {busyAction === '已通过' ? <LoaderCircle className="spin" aria-hidden /> : <Check />}
                通过
              </button>
              <button className="btn btn-sm" disabled={busy} aria-busy={busyAction === '已打回' || undefined} onClick={() => setConfirm('reject')}>
                {busyAction === '已打回' ? <LoaderCircle className="spin" aria-hidden /> : <X />}
                打回
              </button>
            </div>
          ) : item.form === 'answer' ? (
            open ? (
              <div className="att-body view-fade">
                <textarea
                  className="textarea"
                  rows={compact ? 2 : 3}
                  placeholder="写下答复，会同步写入 decisions/ 并进审计"
                  value={text}
                  disabled={busy}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) void submit({ answer: text.trim() }, '已回答')
                  }}
                />
                <div className="att-actions end">
                  <span className="faint att-hint">
                    <span className="kbd">⌘</span> <span className="kbd">↵</span> 提交
                  </span>
                  <button className="btn btn-sm btn-primary" disabled={busy || !text.trim()} aria-busy={busyAction === '已回答' || undefined} onClick={() => submit({ answer: text.trim() }, '已回答')}>
                    {busyAction === '已回答' ? <LoaderCircle className="spin" aria-hidden /> : <CornerDownLeft />}
                    提交回答
                  </button>
                </div>
              </div>
            ) : (
              <div className="att-actions">
                <button className="btn btn-sm" onClick={() => setOpen(true)}>
                  <MessageSquareText />
                  回答
                </button>
              </div>
            )
          ) : (
            <div className="att-body">
              <div className="att-choices">
                {(item.choices ?? []).map((c) => (
                  <button key={c} className={`att-choice pressable${choice === c ? ' on' : ''}`} aria-pressed={choice === c} disabled={busy} onClick={() => setChoice(c)}>
                    <span className="att-radio" />
                    {c}
                  </button>
                ))}
              </div>
              <div className="att-actions end">
                {/* 选项原文要给 workflow 的条件做精确比较，说明（修复 MR、部署信息）单独走 note，下游节点在人工决策里能读到 */}
                {!compact && <input className="input" placeholder="备注（可选，下游节点能看到，如修复 MR / 部署信息）" value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />}
                {/* 编码与 CLI `meshonal answer --choice` 一致：decision 固定为 'choice'，answer 是选中的选项原文 */}
                <button className="btn btn-sm btn-primary" disabled={busy || !choice} aria-busy={busyAction === '已裁决' || undefined} onClick={() => {
                  if (!choice) return
                  const body = { decision: 'choice', answer: choice, ...(text.trim() ? { note: text.trim() } : {}) }
                  if (answerOutcome(item, body).stopped) setConfirm('stop')
                  else void submit(body, '已裁决')
                }}>
                  {busyAction === '已裁决' && <LoaderCircle className="spin" aria-hidden />}
                  提交裁决
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      {confirm && !answered && (
        <Dialog open size="sm" tone="danger" onClose={() => setConfirm(undefined)}
          title={confirm === 'reject' ? '确认打回这项审批？' : `确认${choice}？`}
          description={`${item.requirementId} · ${item.nodeId}`}
          footer={<>
            <button type="button" className="btn" data-autofocus onClick={() => setConfirm(undefined)}>取消</button>
            <button type="button" className="btn btn-danger" onClick={() => {
              setConfirm(undefined)
              if (confirm === 'reject') void submit({ decision: 'reject', answer: text.trim() || undefined }, '已打回')
              else if (choice) void submit({ decision: 'choice', answer: choice, ...(text.trim() ? { note: text.trim() } : {}) }, '已裁决')
            }}>{ds.mock ? '预览处理结果' : confirm === 'reject' ? '确认打回' : `确认${choice}`}</button>
          </>}>
          <div className="ov-form">
            <span>{confirm === 'reject' ? '打回后，流程会按节点规则返工或结束本次运行。' : '提交后会停止本次执行。请先核对运行和节点。'}</span>
            <label className="ov-field">
              <span className="ov-field-label">{confirm === 'reject' ? '打回原因' : '备注'}（选填，写入审计）</span>
              <textarea className="textarea" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
            </label>
          </div>
        </Dialog>
      )}
    </div>
  )
}
