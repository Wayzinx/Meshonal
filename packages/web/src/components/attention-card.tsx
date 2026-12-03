import { useState } from 'react'
import { ArrowRight, ArrowUpRight, Check, ChevronDown, ChevronRight, Clock, CornerDownLeft, FileClock, Gauge, GitBranch, History, Lightbulb, MessageSquareText, PencilLine, RefreshCcwDot, ShieldAlert, Sparkles, TriangleAlert, Undo2, UserRound, UserRoundCheck, Workflow, X } from 'lucide-react'
import type { AttentionItem, AttentionTraceStep } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../api'
import { actorName, fmtDuration, fmtRelative, fmtTokens, tidyText } from '../lib/format'
import { Link, navigate, useSpaceHref } from '../lib/router'
import { NODE_STATUS, toneVar } from '../lib/status'
import { answerOutcome } from './attention-outcome'
import { TimeboxBar } from './timebox'
import { toast } from './ui'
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
              <button type="button" className="att-bound-toggle" onClick={() => setShowAllBound((v) => !v)} aria-expanded={showAllBound}>
                {showAllBound ? <ChevronDown /> : <ChevronRight />}
                {showAllBound ? '收起文件清单' : `其余 ${hiddenCount} 个文件（共 ${grouped.length} 组）`}
              </button>
            )}
          </span>
        )}
      </div>
      {showAllBound && hiddenCount > 0 && (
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
  return (
    <div className="att-trace">
      <div className="att-trace-head">
        <span className="att-trace-title">
          <Sparkles />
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
                  className={`att-step${step.current ? ' is-current' : ''}${active ? ' is-picked' : ''}${hasIssue ? ' has-issue' : ''}`}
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
      {picked && (
        <div className="att-step-detail">
          <div className="att-step-detail-head">
            <b>{picked.title}</b>
            <span className="mono faint">{picked.nodeId}</span>
            {picked.role && <span className="att-duty mono">{picked.role}</span>}
            {picked.harness && <span className="att-duty mono">{picked.harness}</span>}
            {picked.tokens ? <span className="mono faint num">{fmtTokens(picked.tokens)} tok</span> : null}
            <span style={{ flex: 1 }} />
            <Link to={`/run/${item.runId}?node=${encodeURIComponent(picked.nodeId)}&dtab=trace`} className="att-trace-open">
              看该节点 Trace
              <ArrowUpRight />
            </Link>
          </div>
          {picked.error && <div className="att-step-err">{picked.error}</div>}
          {picked.summary && <div className="att-step-summary">{picked.summary}</div>}
          {!picked.error && !picked.summary && <div className="faint">该步骤暂无摘要，可点右侧打开节点 Trace 查看每步工具调用。</div>}
        </div>
      )}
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
function AssumptionBody({ item, busy, compact, onSubmit }: { item: AttentionItem; busy: boolean; compact?: boolean; onSubmit: (body: { answer: string }, label: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(item.assumption ?? '')
  const changed = text.trim() && text.trim() !== item.assumption
  if (!editing)
    return (
      <div className="att-actions">
        <button className="btn btn-sm btn-primary" disabled={busy || !item.assumption} onClick={() => onSubmit({ answer: item.assumption! }, '已确认假设')}>
          <Check />
          确认假设
        </button>
        <button className="btn btn-sm" disabled={busy} onClick={() => setEditing(true)}>
          <PencilLine />
          改答
        </button>
      </div>
    )
  return (
    <div className="att-body">
      <textarea className="textarea" rows={compact ? 2 : 3} value={text} onChange={(e) => setText(e.target.value)} autoFocus aria-label="改答内容" />
      <p className="att-warn">
        <TriangleAlert />
        <span>
          改答后 <span className="mono">{item.nodeId}</span> 与依赖它的节点会标为过期，需要在运行页恢复运行后重跑。
        </span>
      </p>
      <div className="att-actions end">
        <button className="btn btn-sm" onClick={() => (setEditing(false), setText(item.assumption ?? ''))}>
          取消
        </button>
        <button className="btn btn-sm btn-primary" disabled={busy || !changed} onClick={() => onSubmit({ answer: text.trim() }, '已改答')}>
          <CornerDownLeft />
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

/** 一条待办：审批 / 回答 / 选择，可以直接在卡片里处理。 */
export function AttentionCard({ item, reqTitle, compact, fallback }: { item: AttentionItem; reqTitle?: string; compact?: boolean; fallback?: AssigneeFallback }) {
  const ds = useSource()
  const at = useSpaceHref()
  const [text, setText] = useState('')
  const [choice, setChoice] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(!compact)
  const [full, setFull] = useState(false)
  // 长提问（例如门禁明细）先收成几行，要看再展开，免得一张卡片占满整屏
  const ask = tidyText(item.ask)
  const long = !compact && (ask.length > LONG_ASK || ask.split('\n').length > 6)
  const meta = attentionMeta(item)
  const Icon = meta.icon
  const answered = Boolean(item.answeredAt)

  async function submit(body: { decision?: string; answer?: string; note?: string }, label: string) {
    setBusy(true)
    try {
      await ds.answer(item.requestId, body)
      if (label === '已改答')
        toast(`${label}：${item.requirementId} · ${item.nodeId}`, {
          body: '这个节点与依赖它的节点已标为过期，恢复运行后会按新的回答重跑。',
          action: { label: '去运行页', onClick: () => navigate(at(`/run/${item.runId}?node=${encodeURIComponent(item.nodeId)}`)) },
        })
      else if (label === '已确认假设' || ds.mock) toast(`${label}：${item.requirementId} · ${item.nodeId}`, { body: ds.mock ? '演示数据：已记入本页内存中的审计日志。' : '假设已确认，运行照常继续。', tone: 'success' })
      else {
        const outcome = answerOutcome(item, body)
        toast(`${label}：${item.requirementId} · ${item.nodeId}`, {
          body: outcome.body,
          tone: outcome.tone,
          action: outcome.stopped
            ? { label: '去需求页', onClick: () => navigate(at(`/req/${item.requirementId}`)) }
            : { label: '查看推进轨迹', onClick: () => navigate(at(`/run/${item.runId}?view=trace`)) },
        })
      }
    } catch (e) {
      toast('提交失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      // 失败也要刷新：服务端可能已记下回答（如审批通过但应用失败），不刷新卡片会一直留着按钮让人反复点。
      invalidate()
      setBusy(false)
    }
  }

  return (
    <div data-steward-anchor={`${item.requestId} ${item.requirementId}`} className={`att-card${compact ? ' compact' : ''}${answered ? ' answered' : ''}${item.stale ? ' stale' : ''}`}>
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
            <button type="button" className="att-more" aria-expanded={full} onClick={() => setFull((x) => !x)}>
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
      {!answered && item.timebox && item.kind !== 'assumption' && <TimeboxBar createdAt={item.createdAt} timebox={item.timebox} assumption={item.assumption} form={item.form} remindedAt={item.remindedAt} compact={compact} />}

      {answered ? (
        <div className={`att-result${item.handedBack ? ' is-back' : ''}`}>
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
        <AssumptionBody item={item} busy={busy} compact={compact} onSubmit={submit} />
      ) : item.form === 'approve' ? (
        <div className="att-actions">
          {!compact && <input className="input" placeholder="意见（可选，进审计）" value={text} onChange={(e) => setText(e.target.value)} />}
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => submit({ decision: 'approve', answer: text || undefined }, '已通过')}>
            <Check />
            通过
          </button>
          <button className="btn btn-sm" disabled={busy} onClick={() => submit({ decision: 'reject', answer: text || undefined }, '已打回')}>
            <X />
            打回
          </button>
        </div>
      ) : item.form === 'answer' ? (
        open ? (
          <div className="att-body">
            <textarea
              className="textarea"
              rows={compact ? 2 : 3}
              placeholder="写下答复，会同步写入 decisions/ 并进审计"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) void submit({ answer: text.trim() }, '已回答')
              }}
            />
            <div className="att-actions end">
              <span className="faint att-hint">
                <span className="kbd">⌘</span> <span className="kbd">↵</span> 提交
              </span>
              <button className="btn btn-sm btn-primary" disabled={busy || !text.trim()} onClick={() => submit({ answer: text.trim() }, '已回答')}>
                <CornerDownLeft />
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
              <button key={c} className={`att-choice${choice === c ? ' on' : ''}`} onClick={() => setChoice(c)}>
                <span className="att-radio" />
                {c}
              </button>
            ))}
          </div>
          <div className="att-actions end">
            {/* 选项原文要给 workflow 的条件做精确比较，说明（修复 MR、部署信息）单独走 note，下游节点在人工决策里能读到 */}
            {!compact && <input className="input" placeholder="备注（可选，下游节点能看到，如修复 MR / 部署信息）" value={text} onChange={(e) => setText(e.target.value)} />}
            {/* 编码与 CLI `meshonal answer --choice` 一致：decision 固定为 'choice'，answer 是选中的选项原文 */}
            <button className="btn btn-sm btn-primary" disabled={busy || !choice} onClick={() => choice && submit({ decision: 'choice', answer: choice, ...(text.trim() ? { note: text.trim() } : {}) }, '已裁决')}>
              提交裁决
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
