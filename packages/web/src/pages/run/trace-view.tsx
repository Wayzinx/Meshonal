import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  FileCode2,
  Filter,
  Flame,
  Layers,
  MessageSquare,
  RefreshCcw,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react'
import type { RunExecutionTrace, TraceAttempt, TraceBottleneck, TraceInvocation, TraceNode, TraceSignal, TraceToolSpan } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { harnessHue } from '../../components/agent-mark'
import { EmptyState, ErrorState, Segmented, Skeleton, toast } from '../../components/ui'
import { toolAction } from '../../lib/actions'
import { fmtDuration, fmtTime, fmtTokens } from '../../lib/format'
import { setQuery } from '../../lib/router'
import { NODE_STATUS, toneVar } from '../../lib/status'
import './trace-view.css'

type TraceMode = 'all' | 'issues' | 'tools'

const BOTTLENECK_LABEL: Record<TraceBottleneck['kind'], string> = {
  human_wait: '人工等待',
  repeated_failure: '重复失败',
  harness_fallback: 'Harness 切换',
  guard_violation: '守卫拦截',
  review_churn: '评审往返',
  output_repair: '输出修正',
  long_step: '长步骤',
  context_pressure: '上下文压力',
  hollow_execution: '疑似空转',
  node_failed: '执行失败',
}

function SpanRow({ span, baseMs, maxMs, defaultOpen = false }: { span: TraceToolSpan; baseMs: number; maxMs: number; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen || span.ok === false)
  const act = toolAction(span.tool, span.input, span.output, span.ok)
  const dur = span.durationMs ?? 0
  const startOff = Math.max(0, Date.parse(span.startedAt) - baseMs)
  const leftPct = maxMs > 0 ? Math.min(96, (startOff / maxMs) * 100) : 0
  const widthPct = maxMs > 0 ? Math.max(1.5, Math.min(100 - leftPct, (Math.max(dur, 80) / maxMs) * 100)) : 4
  return (
    <div className={`tr-span${span.ok === false ? ' is-fail' : ''}${span.long ? ' is-long' : ''}`}>
      <button type="button" className="tr-span-row" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="tr-caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
        <span className="tr-span-icon">{span.ok === false ? <XCircle /> : <Terminal />}</span>
        <span className="tr-span-verb">{act.verb}</span>
        <span className="tr-span-target mono truncate" title={span.input}>
          {act.target || span.tool}
        </span>
        {span.long && <span className="tr-pill warn">长步骤</span>}
        {span.ok === false && <span className="tr-pill fail">失败</span>}
        <span className="tr-bar-track" aria-hidden="true">
          <i className="tr-bar-fill" style={{ left: `${leftPct}%`, width: `${widthPct}%` }} />
        </span>
        <span className="tr-span-dur mono num">{fmtDuration(dur)}</span>
      </button>
      {open && (
        <div className="tr-span-body">
          <div className="tr-code-line mono">
            <b>{span.tool}</b> {span.input}
          </div>
          {span.output && <pre className="tr-pre">{span.output.length > 4000 ? `${span.output.slice(0, 4000)}\n…（输出过长已截断）` : span.output}</pre>}
          <div className="tr-span-meta mono faint">
            {fmtTime(span.startedAt)}
            {span.endedAt && ` → ${fmtTime(span.endedAt)}`} · #{span.seqStart}
            {span.seqEnd && span.seqEnd !== span.seqStart ? `–#${span.seqEnd}` : ''}
          </div>
        </div>
      )}
    </div>
  )
}

function SignalList({ signals }: { signals: TraceSignal[] }) {
  if (!signals.length) return null
  return (
    <div className="tr-signals">
      {signals.map((sig) => (
        <div key={`${sig.seq}-${sig.kind}`} className={`tr-sig is-${sig.tone}`}>
          <span className="tr-sig-time mono num">{fmtTime(sig.ts)}</span>
          <span className="tr-sig-title">{sig.title}</span>
          {sig.detail && <span className="tr-sig-detail mono truncate" title={sig.detail}>{sig.detail}</span>}
        </div>
      ))}
    </div>
  )
}

function InvocationCard({ inv, filter, onOpenPrompt }: { inv: TraceInvocation; filter: TraceMode; onOpenPrompt?: () => void }) {
  const hasIssue = inv.outcome === 'error' || inv.fallbackIndex > 0 || inv.toolSpans.some((s) => s.ok === false || s.long) || inv.signals.some((s) => s.tone === 'error' || s.tone === 'warn')
  const [open, setOpen] = useState(hasIssue || inv.toolSpans.length <= 12)
  const [showMsgs, setShowMsgs] = useState(false)
  const spans = useMemo(() => {
    if (filter === 'issues') return inv.toolSpans.filter((s) => s.ok === false || s.long)
    return inv.toolSpans
  }, [inv.toolSpans, filter])
  const signals = useMemo(() => {
    if (filter === 'tools') return inv.signals.filter((s) => s.kind === 'fallback' || s.kind === 'error' || s.kind === 'guard')
    if (filter === 'issues') return inv.signals.filter((s) => s.tone === 'error' || s.tone === 'warn')
    return inv.signals
  }, [inv.signals, filter])
  const baseMs = Date.parse(inv.startedAt)
  const maxMs = Math.max(inv.durationMs ?? 1000, 1000)
  const ctxPct = inv.contextWindow && inv.contextPeak ? Math.round((inv.contextPeak / inv.contextWindow) * 100) : undefined
  const totalTok = inv.tokens ? inv.tokens.input + inv.tokens.output : 0
  const roleLabel = inv.round ? `${inv.role} · R${inv.round}` : inv.agentRole && inv.agentRole !== inv.role ? `${inv.role} (${inv.agentRole})` : inv.role

  return (
    <div className={`tr-inv${inv.outcome === 'error' ? ' is-fail' : ''}${inv.fallbackIndex > 0 ? ' is-fallback' : ''}`}>
      <button type="button" className="tr-inv-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="tr-caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
        <i className="tr-inv-swatch" style={{ background: harnessHue(inv.harness) }} />
        <span className="tr-inv-role">{roleLabel}</span>
        <span className="tr-inv-harness mono">
          {inv.harness}
          {inv.model ? ` · ${inv.model}` : ''}
        </span>
        {inv.fallbackIndex > 0 && (
          <span className="tr-pill warn" title="主 Harness 失败后切入备用候选">
            <RefreshCcw /> 备用 #{inv.fallbackIndex}
          </span>
        )}
        {inv.repair ? <span className="tr-pill warn">修正 #{inv.repair}</span> : null}
        {inv.outcome === 'error' && <span className="tr-pill fail">调用失败</span>}
        {inv.outcome === 'ok' && <span className="tr-pill ok">成功</span>}
        <span style={{ flex: 1 }} />
        {inv.toolSpans.length > 0 && (
          <span className="tr-inv-stat mono num">
            <Wrench /> {inv.toolSpans.length}
          </span>
        )}
        {totalTok > 0 && <span className="tr-inv-stat mono num">{fmtTokens(totalTok)} tok</span>}
        {ctxPct !== undefined && (
          <span className={`tr-inv-stat mono num${ctxPct >= 80 ? ' is-warn' : ''}`} title="上下文窗口峰值占比">
            <Layers /> {ctxPct}%
          </span>
        )}
        {inv.durationMs !== undefined && <span className="tr-inv-stat mono num">{fmtDuration(inv.durationMs)}</span>}
      </button>
      {open && (
        <div className="tr-inv-body">
          {inv.error && <div className="tr-err-box mono">{inv.error}</div>}
          {(inv.promptTokens || inv.promptPreview) && filter !== 'tools' && (
            <div className="tr-prompt-chip">
              <FileCode2 />
              <span className="faint">输入上下文</span>
              {inv.promptTokens ? <span className="mono num">{fmtTokens(inv.promptTokens)} tok</span> : null}
              {inv.promptItemCount ? <span className="faint">· {inv.promptItemCount} 项</span> : null}
              {inv.promptPreview && <span className="faint truncate">{inv.promptPreview}</span>}
              {onOpenPrompt && (
                <button type="button" className="tr-link-btn" onClick={onOpenPrompt}>
                  看完整 Prompt
                </button>
              )}
            </div>
          )}
          <SignalList signals={signals} />
          {spans.length > 0 && (
            <div className="tr-spans">
              {spans.map((span, idx) => (
                <SpanRow key={`${span.seqStart}-${idx}`} span={span} baseMs={baseMs} maxMs={maxMs} />
              ))}
            </div>
          )}
          {inv.assistantSummary && filter !== 'tools' && (
            <div className="tr-msg-summary">
              <MessageSquare />
              <span className="truncate">{inv.assistantSummary}</span>
              {inv.messages.length > 0 && (
                <button type="button" className="tr-link-btn" onClick={() => setShowMsgs((v) => !v)}>
                  {showMsgs ? '收起思考/回复' : `展开 ${inv.messages.length} 条回复`}
                </button>
              )}
            </div>
          )}
          {showMsgs && inv.messages.length > 0 && (
            <div className="tr-msgs">
              {inv.messages.map((m) => (
                <pre key={m.seq} className="tr-pre">
                  {m.text}
                </pre>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function AttemptBlock({ attempt, filter, showHeader, onOpenPrompt }: { attempt: TraceAttempt; filter: TraceMode; showHeader: boolean; onOpenPrompt?: () => void }) {
  const [open, setOpen] = useState(true)
  const st = NODE_STATUS[attempt.status === 'running' ? 'running' : attempt.status]
  return (
    <div className="tr-attempt">
      {showHeader && (
        <button type="button" className="tr-attempt-head" onClick={() => setOpen((v) => !v)}>
          <span className="tr-caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
          <i className="tr-dot" style={{ background: toneVar(st.tone) }} />
          <span className="mono">第 {attempt.attempt} 次尝试</span>
          <span className="faint">{st.label}</span>
          {attempt.durationMs ? <span className="mono faint num">{fmtDuration(attempt.durationMs)}</span> : null}
          {attempt.error && <span className="tr-attempt-err truncate">{attempt.error}</span>}
        </button>
      )}
      {open && (
        <div className="tr-attempt-body">
          <SignalList signals={attempt.signals} />
          {attempt.invocations.map((inv) => (
            <InvocationCard key={inv.id} inv={inv} filter={filter} onOpenPrompt={onOpenPrompt} />
          ))}
        </div>
      )}
    </div>
  )
}

/** 单节点结构化 Trace（供抽屉 Trace Tab 与整页轨迹视图复用）。 */
export function StructuredNodeTrace({ node, filter = 'all', onOpenPrompt }: { node: TraceNode; filter?: TraceMode; onOpenPrompt?: () => void }) {
  if (!node.attempts.length && !node.bottlenecks.length) {
    return <EmptyState compact icon={Cpu} title="暂无执行轨迹" body="该节点尚未启动或未产生调用事件。" />
  }
  return (
    <div className="tr-node-content">
      {node.bottlenecks.length > 0 && (
        <div className="tr-node-bottlenecks">
          {node.bottlenecks.map((b, i) => (
            <div key={`${b.kind}-${i}`} className={`tr-b-chip is-${b.severity}`}>
              <AlertTriangle />
              <b>{BOTTLENECK_LABEL[b.kind]}</b>
              <span>{b.summary}</span>
            </div>
          ))}
        </div>
      )}
      {node.error && <div className="tr-err-box mono">{node.error}</div>}
      {node.attempts.map((att) => (
        <AttemptBlock key={att.attempt} attempt={att} filter={filter} showHeader={node.attempts.length > 1} onOpenPrompt={onOpenPrompt} />
      ))}
    </div>
  )
}

/** 运行页顶层「轨迹」视图（?view=trace）：瓶颈诊断带 + Agent 交接链路 + 结构化 Span 瀑布树。 */
export function RunTraceView({ runId, liveTick, selected, toolbar }: { runId: string; liveTick: number; selected?: string; toolbar: ReactNode }) {
  const q = useAsync((s) => s.runTrace(runId), [runId])
  const reload = useRef(q.reload)
  reload.current = q.reload
  useEffect(() => {
    if (liveTick) reload.current()
  }, [liveTick])

  const [filter, setFilter] = useState<TraceMode>('all')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const nodeRefs = useRef<Map<string, HTMLElement>>(new Map())

  const trace: RunExecutionTrace | undefined = q.data
  // 默认展开有卡点/失败/选中节点，其他已完成节点收成紧凑一行，避免满屏噪音
  useEffect(() => {
    if (!trace) return
    setExpanded((prev) => {
      if (prev.size > 0) return prev
      const next = new Set<string>()
      if (selected) next.add(selected)
      for (const n of trace.nodes) {
        if (n.bottlenecks.some((b) => b.severity === 'critical') || n.status === 'failed' || n.status === 'blocked' || n.status === 'waiting_human' || n.status === 'running') {
          next.add(n.nodeId)
        }
      }
      if (!next.size && trace.nodes[0]) next.add(trace.nodes[0].nodeId)
      return next
    })
  }, [trace, selected])

  const jumpToNode = (nodeId: string) => {
    setExpanded((prev) => new Set(prev).add(nodeId))
    setTimeout(() => nodeRefs.current.get(nodeId)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40)
  }

  const visibleNodes = useMemo(() => {
    if (!trace) return []
    if (filter === 'issues') return trace.nodes.filter((n) => n.bottlenecks.length > 0 || n.status === 'failed' || n.status === 'blocked' || n.status === 'waiting_human')
    if (filter === 'tools') return trace.nodes.filter((n) => n.toolCallCount > 0 || n.fallbackCount > 0)
    return trace.nodes
  }, [trace, filter])

  if (q.error && !trace) return <ErrorState error={q.error} onRetry={q.reload} />

  const activePct = trace && trace.totalMs > 0 ? Math.min(100, Math.round((trace.activeMs / trace.totalMs) * 100)) : 0
  const waitPct = trace && trace.totalMs > 0 ? Math.min(100 - activePct, Math.round((trace.waitMs / trace.totalMs) * 100)) : 0

  return (
    <div className="tr-page">
      <div className="tr-topbar">
        <Segmented<TraceMode>
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: `全部节点${trace ? ` (${trace.nodes.length})` : ''}`, icon: Filter },
            { value: 'issues', label: `仅看卡点${trace ? ` (${trace.bottlenecks.length})` : ''}`, icon: Flame },
            { value: 'tools', label: '工具与切换', icon: Wrench },
          ]}
        />
        <span style={{ flex: 1 }} />
        {trace && <ExportTraceButton runId={runId} title={`${trace.requirementId} · ${trace.workflowTitle}`} />}
        {toolbar}
      </div>

      {!trace ? (
        <div className="tr-loading">
          <Skeleton h={76} />
          <Skeleton h={48} />
          <Skeleton h={140} />
        </div>
      ) : (
        <div className="tr-scroll">
          {/* 1. 顶部卡点诊断 & 耗时拆解带 */}
          <section className="tr-summary-card">
            <div className="tr-kpis">
              <div className="tr-kpi">
                <span className="tr-kpi-label">总跨度</span>
                <b className="mono num">{fmtDuration(trace.totalMs)}</b>
              </div>
              <div className="tr-kpi">
                <span className="tr-kpi-label">有效执行</span>
                <b className="mono num is-ok">{fmtDuration(trace.activeMs)}</b>
              </div>
              <div className="tr-kpi">
                <span className="tr-kpi-label">人工等待 / 空窗</span>
                <b className={`mono num${trace.waitMs > 300_000 ? ' is-warn' : ''}`}>{fmtDuration(Math.max(trace.waitMs, trace.idleGapMs))}</b>
              </div>
              <div className="tr-kpi">
                <span className="tr-kpi-label">工具步骤</span>
                <b className="mono num">{trace.toolCallCount}</b>
              </div>
              <div className="tr-kpi">
                <span className="tr-kpi-label">Harness 切换</span>
                <b className={`mono num${trace.fallbackCount > 0 ? ' is-warn' : ''}`}>{trace.fallbackCount}</b>
              </div>
              <div className="tr-kpi">
                <span className="tr-kpi-label">总 Token</span>
                <b className="mono num">{fmtTokens(trace.totalTokens)}</b>
              </div>
            </div>
            <div className="tr-ratio-bar" title={`有效执行 ${activePct}% · 人工等待 ${waitPct}% · 其他空窗 ${Math.max(0, 100 - activePct - waitPct)}%`}>
              <i className="tr-ratio-active" style={{ width: `${activePct}%` }} />
              <i className="tr-ratio-wait" style={{ width: `${waitPct}%` }} />
            </div>
            {trace.bottlenecks.length > 0 ? (
              <div className="tr-bottlenecks">
                <span className="tr-bottlenecks-label">
                  <Flame /> 诊断出的卡点 ({trace.bottlenecks.length})
                </span>
                <div className="tr-bottleneck-list">
                  {trace.bottlenecks.slice(0, 6).map((b, idx) => (
                    <button key={`${b.nodeId}-${b.kind}-${idx}`} type="button" className={`tr-b-btn is-${b.severity}`} onClick={() => jumpToNode(b.nodeId)}>
                      <span className="mono">{b.nodeId}</span>
                      <b>{BOTTLENECK_LABEL[b.kind]}</b>
                      <span className="truncate">{b.summary}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="tr-clean">
                <CheckCircle2 /> 本次运行未检测到明显卡点或异常切换。
              </div>
            )}
          </section>

          {/* 2. Agent 间交接链路条 */}
          <section className="tr-handoff-strip" aria-label="Agent 间交接链路">
            {trace.nodes.map((n, idx) => {
              const st = NODE_STATUS[n.status]
              const crit = n.bottlenecks.some((b) => b.severity === 'critical')
              const warn = !crit && n.bottlenecks.some((b) => b.severity === 'warn')
              const isOpen = expanded.has(n.nodeId)
              return (
                <span key={n.nodeId} className="tr-hop">
                  {idx > 0 && <ArrowRight className="tr-hop-arrow" />}
                  <button
                    type="button"
                    className={`tr-hop-node${isOpen ? ' is-open' : ''}${crit ? ' is-crit' : warn ? ' is-warn' : ''}`}
                    onClick={() => jumpToNode(n.nodeId)}
                  >
                    <i className="tr-dot" style={{ background: toneVar(st.tone) }} />
                    <span className="tr-hop-title">{n.title.length > 14 ? `${n.title.slice(0, 13)}…` : n.title}</span>
                    <span className="tr-hop-meta mono num">
                      {n.activeMs > 0 ? fmtDuration(n.activeMs) : n.waitMs > 0 ? `等 ${fmtDuration(n.waitMs)}` : st.label}
                    </span>
                    {n.outputs.length > 0 && <span className="tr-hop-out mono">{n.outputs.length} 产物</span>}
                  </button>
                </span>
              )
            })}
          </section>

          {/* 3. 分层节点瀑布树 */}
          <section className="tr-tree">
            {visibleNodes.length === 0 ? (
              <EmptyState icon={CheckCircle2} title="当前筛选下没有节点" body="切换回「全部节点」查看完整执行过程。" />
            ) : (
              visibleNodes.map((n) => {
                const st = NODE_STATUS[n.status]
                const isOpen = expanded.has(n.nodeId)
                const topB = n.bottlenecks[0]
                return (
                  <article
                    key={n.nodeId}
                    ref={(el) => {
                      if (el) nodeRefs.current.set(n.nodeId, el)
                      else nodeRefs.current.delete(n.nodeId)
                    }}
                    className={`tr-node-card${selected === n.nodeId ? ' is-selected' : ''}${topB?.severity === 'critical' ? ' is-crit' : ''}`}
                  >
                    <div className="tr-node-head" onClick={() => setExpanded((prev) => { const next = new Set(prev); if (next.has(n.nodeId)) next.delete(n.nodeId); else next.add(n.nodeId); return next })}>
                      <span className="tr-caret">{isOpen ? <ChevronDown /> : <ChevronRight />}</span>
                      <i className="tr-dot" style={{ background: toneVar(st.tone) }} />
                      <div className="tr-node-titles">
                        <div className="tr-node-title-line">
                          <b>{n.title}</b>
                          <span className="mono faint">{n.nodeId}</span>
                          {n.role && <span className="tr-role-tag mono">{n.role}</span>}
                          {topB && <span className={`tr-pill ${topB.severity === 'critical' ? 'fail' : 'warn'}`}>{BOTTLENECK_LABEL[topB.kind]}</span>}
                        </div>
                        {(n.error || n.summary) && <div className={`tr-node-sub truncate${n.error ? ' is-err' : ''}`}>{n.error ?? n.summary}</div>}
                      </div>
                      <div className="tr-node-metrics mono num">
                        {n.activeMs > 0 && <span title="有效执行"><Clock /> {fmtDuration(n.activeMs)}</span>}
                        {n.waitMs > 0 && <span className="is-warn" title="人工等待">等 {fmtDuration(n.waitMs)}</span>}
                        {n.toolCallCount > 0 && <span title="工具步骤"><Wrench /> {n.toolCallCount}</span>}
                        {n.fallbackCount > 0 && <span className="is-warn" title="Harness 切换">换×{n.fallbackCount}</span>}
                        {n.tokens > 0 && <span>{fmtTokens(n.tokens)}</span>}
                      </div>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={(e) => {
                          e.stopPropagation()
                          setQuery({ node: n.nodeId, dtab: 'overview' })
                        }}
                      >
                        详情
                      </button>
                    </div>
                    {isOpen && (
                      <div className="tr-node-body">
                        <StructuredNodeTrace
                          node={n}
                          filter={filter}
                          onOpenPrompt={() => setQuery({ node: n.nodeId, dtab: 'prompt' })}
                        />
                        {n.outputs.length > 0 && (
                          <div className="tr-outputs">
                            <span className="faint">交付产物 ({n.outputs.length})：</span>
                            {n.outputs.slice(0, 6).map((o) => (
                              <span key={o.path} className="tr-out-chip mono">
                                {o.path}
                                {o.version ? `@v${o.version}` : ''}
                              </span>
                            ))}
                            {n.outputs.length > 6 && <span className="faint mono">…+{n.outputs.length - 6}</span>}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                )
              })
            )}
          </section>
        </div>
      )}
    </div>
  )
}

function ExportTraceButton({ runId, title }: { runId: string; title: string }) {
  const ds = useSource()
  const [busy, setBusy] = useState(false)
  async function handleExport() {
    setBusy(true)
    try {
      const res = await ds.exportTraceToSuiteCase({ runId, title: `回归：${title}` })
      toast('已沉淀为回归评测用例', { body: `用例 ${res.evalCase.id} 已加入套件 ${res.suiteId}`, tone: 'success' })
    } catch (e) {
      toast('沉淀回归用例失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <button type="button" className="btn btn-xs" disabled={busy} onClick={handleExport} title="把这条执行轨迹转成基准回归用例，存入空间评测套件">
      <BookmarkPlus />
      {busy ? '沉淀中…' : '沉淀为回归用例'}
    </button>
  )
}
