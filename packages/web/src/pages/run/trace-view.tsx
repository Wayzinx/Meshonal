import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  BookmarkPlus,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Cpu,
  FileCode2,
  Filter,
  Flame,
  Layers,
  ListTree,
  MessageSquare,
  MessagesSquare,
  RefreshCcw,
  ScrollText,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react'
import type { RunExecutionTrace, TraceAttempt, TraceBottleneck, TraceInvocation, TraceNode, TraceSignal, TraceToolSpan } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { harnessHue } from '../../components/agent-mark'
import { DispatchReason, dispatchReason } from '../../components/dispatch-reason'
import { EmptyState, ErrorState, Segmented, Skeleton, StatusBadge, toast } from '../../components/ui'
import { toolAction } from '../../lib/actions'
import { fmtDuration, fmtTime, fmtTokens } from '../../lib/format'
import { Markdown } from '../../lib/markdown'
import { Link, setQuery } from '../../lib/router'
import { labLink } from '../eval/lab-model'
import { NODE_STATUS, nodeStatusMeta, toneVar } from '../../lib/status'
import { AiTracePanel, OtelTracePanel } from './trace-projections'
import './trace-view.css'

type TraceMode = 'all' | 'issues' | 'tools'
type TraceProjection = 'human' | 'ai' | 'otel'

type SelectedSpan =
  | { kind: 'node'; nodeId: string }
  | { kind: 'invocation'; nodeId: string; attempt: number; invId: string }
  | { kind: 'tool'; nodeId: string; attempt: number; invId: string; toolIdx: number }

const TOOL_PAGE_SIZE = 60

const BOTTLENECK_LABEL: Record<TraceBottleneck['kind'], string> = {
  human_wait: '人工等待',
  dispatch_wait: '等派活',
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

function prettyJson(raw: string): string {
  const t = raw.trim()
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2)
    } catch {
      return raw
    }
  }
  return raw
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
        {span.ok === undefined && <span className="tr-pill warn">{span.endedAt ? '结果未知' : '未见结束回执'}</span>}
        {span.long && <span className="tr-pill warn">长步骤</span>}
        {span.ok === false && <span className="tr-pill fail">失败</span>}
        <span className="tr-bar-track" aria-hidden="true">
          <i className="tr-bar-fill" style={{ left: `${leftPct}%`, width: `${widthPct}%` }} />
        </span>
        <span className="tr-span-dur mono num">{span.durationMs === undefined ? '—' : fmtDuration(dur)}</span>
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
          <span className="tr-sig-time mono num" title={sig.ts}>#{sig.seq}</span>
          <span className="tr-sig-title">{sig.title}</span>
          {sig.detail && <span className="tr-sig-detail mono truncate" title={sig.detail}>{sig.detail}</span>}
        </div>
      ))}
    </div>
  )
}

function InvocationCard({ inv, filter, onOpenPrompt }: { inv: TraceInvocation; filter: TraceMode; onOpenPrompt?: (seq: number) => void }) {
  const switched = inv.signals.some((s) => s.kind === 'fallback')
  const hasIssue = inv.outcome === 'error' || switched || inv.toolSpans.some((s) => s.ok !== true || s.long) || inv.signals.some((s) => s.tone === 'error' || s.tone === 'warn')
  const [open, setOpen] = useState(hasIssue || inv.toolSpans.length <= 12)
  const [showMsgs, setShowMsgs] = useState(false)
  const [showAllTools, setShowAllTools] = useState(false)
  const spans = useMemo(() => {
    if (filter === 'issues') return inv.toolSpans.filter((s) => s.ok !== true || s.long)
    return inv.toolSpans
  }, [inv.toolSpans, filter])
  const visibleSpans = showAllTools ? spans : spans.slice(0, TOOL_PAGE_SIZE)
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
    <div className={`tr-inv${inv.outcome === 'error' ? ' is-fail' : ''}${switched ? ' is-fallback' : ''}`}>
      <button type="button" className="tr-inv-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="tr-caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
        <i className="tr-inv-swatch" style={{ background: harnessHue(inv.harness) }} />
        <span className="tr-inv-role">{roleLabel}</span>
        <span className="tr-inv-harness mono">
          {inv.harness}
          {inv.model ? ` · ${inv.model}` : ''}
        </span>
        {inv.fallbackIndex > 0 && (
          <span className={`tr-pill${switched ? ' warn' : ''}`} title={inv.dispatch ? dispatchReason(inv.dispatch) : '主选用不了，换成了备用'}>
            {switched && <RefreshCcw />} 备用 #{inv.fallbackIndex}
          </span>
        )}
        {inv.repair ? <span className="tr-pill warn">修正 #{inv.repair}</span> : null}
        {inv.outcome === 'cancelled' && <span className="tr-pill warn">已取消</span>}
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
          {inv.dispatch && filter === 'all' && <DispatchReason decision={inv.dispatch} />}
          {(inv.promptTokens || inv.promptPreview) && filter !== 'tools' && (
            <div className="tr-prompt-chip">
              <FileCode2 />
              <span className="faint">输入上下文</span>
              {inv.promptTokens ? <span className="mono num">{fmtTokens(inv.promptTokens)} tok</span> : null}
              {inv.promptItemCount ? <span className="faint">· {inv.promptItemCount} 项</span> : null}
              {inv.promptPreview && <span className="faint truncate">{inv.promptPreview}</span>}
              {onOpenPrompt && inv.promptSeq !== undefined && (
                <button type="button" className="tr-link-btn" onClick={() => onOpenPrompt(inv.promptSeq!)}>
                  看完整 Prompt
                </button>
              )}
            </div>
          )}
          <SignalList signals={signals} />
          {visibleSpans.length > 0 && (
            <div className="tr-spans">
              {visibleSpans.map((span, idx) => (
                <SpanRow key={`${span.seqStart}-${idx}`} span={span} baseMs={baseMs} maxMs={maxMs} />
              ))}
              {!showAllTools && spans.length > TOOL_PAGE_SIZE && (
                <button type="button" className="btn btn-xs btn-ghost" onClick={() => setShowAllTools(true)}>
                  展开其余 {spans.length - TOOL_PAGE_SIZE} 条工具调用
                </button>
              )}
            </div>
          )}
          {inv.messages.length > 0 && filter !== 'tools' && (
            <div className="tr-msg-summary">
              <MessageSquare />
              <span className="truncate">{inv.assistantSummary ?? `${inv.messages.length} 条思考与回复`}</span>
              <button type="button" className="tr-link-btn" onClick={() => setShowMsgs((v) => !v)}>
                {showMsgs ? '收起思考/回复' : `展开 ${inv.messages.length} 条`}
              </button>
            </div>
          )}
          {showMsgs && inv.messages.length > 0 && (
            <div className="tr-msgs">
              {inv.messages.map((m) => (
                <div key={m.seq} className={`tr-msg-item is-${m.kind ?? m.role}`}>
                  <div className="tr-msg-item-meta mono faint">
                    {m.kind === 'thought' ? '思考' : m.kind === 'plan' ? '计划' : m.role === 'assistant' ? '回复' : '系统'} · #{m.seq}
                  </div>
                  <pre className="tr-pre">{m.text}</pre>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function AttemptBlock({ attempt, filter, showHeader, onOpenPrompt }: { attempt: TraceAttempt; filter: TraceMode; showHeader: boolean; onOpenPrompt?: (seq: number) => void }) {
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

/** 单节点结构化 Trace（供抽屉 Trace Tab 复用）。 */
export function StructuredNodeTrace({ node, filter = 'all', onOpenPrompt }: { node: TraceNode; filter?: TraceMode; onOpenPrompt?: (seq: number) => void }) {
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

/** 右侧 Langfuse / Phoenix 风格 Span 详情检视面板。 */
function SpanInspector({
  trace,
  selection,
  onSelect,
}: {
  trace: RunExecutionTrace
  selection: SelectedSpan | null
  onSelect: (s: SelectedSpan) => void
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const copy = async (key: string, value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      toast(label, { tone: 'success', duration: 1800 })
      window.setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500)
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }

  if (!selection) {
    return <EmptyState icon={ListTree} title="选择左侧任一节点或 Span" body="点击左侧瀑布树中的节点、LLM 调用或工具步骤，在这里检视完整输入输出与耗时。" />
  }

  const node = trace.nodes.find((n) => n.nodeId === selection.nodeId)
  if (!node) return <EmptyState icon={ListTree} title="未找到所选节点" body="请在左侧瀑布树重新选择。" />

  const openSessionBtn = (
    <button
      type="button"
      className="btn btn-xs btn-primary"
      onClick={() => setQuery({ view: 'sessions', node: node.nodeId, dtab: undefined })}
    >
      <MessagesSquare size={13} />
      打开会话
    </button>
  )

  if (selection.kind === 'tool') {
    const att = node.attempts.find((a) => a.attempt === selection.attempt)
    const inv = att?.invocations.find((i) => i.id === selection.invId)
    const span = inv?.toolSpans[selection.toolIdx]
    if (!span || !inv) return <EmptyState icon={Terminal} title="未找到所选工具步骤" />
    const act = toolAction(span.tool, span.input, span.output, span.ok)
    const inputText = prettyJson(span.input)
    const outputText = span.output ? prettyJson(span.output) : undefined
    return (
      <div className="tr-insp">
        <header className="tr-insp-head">
          <div className="tr-insp-title-row">
            <span className="tr-kind-tag is-tool">TOOL</span>
            <b className="truncate">{act.verb} {act.target || span.tool}</b>
            {span.ok === true && <span className="tr-pill ok">成功</span>}
            {span.ok === false && <span className="tr-pill fail">失败</span>}
            {span.ok === undefined && <span className="tr-pill warn">{span.endedAt ? '结果未知' : '运行中/未闭合'}</span>}
          </div>
          <div className="tr-insp-meta mono faint">
            <span>{span.tool}</span>
            <span>·</span>
            <span>{fmtTime(span.startedAt)}{span.endedAt ? ` → ${fmtTime(span.endedAt)}` : ''}</span>
            <span>·</span>
            <span>{span.durationMs !== undefined ? fmtDuration(span.durationMs) : '—'}</span>
            <span>·</span>
            <span>#{span.seqStart}{span.seqEnd && span.seqEnd !== span.seqStart ? `–#${span.seqEnd}` : ''}</span>
          </div>
          <div className="tr-insp-actions">
            {openSessionBtn}
            <Link className="btn btn-xs" to={labLink({ kind: 'node', runId: trace.runId, nodeId: node.nodeId }, inv.id, span.seqStart)}>查看调用时的上下文</Link>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setQuery({ node: node.nodeId, dtab: 'trace', seq: String(span.seqStart) })}
            >
              <ScrollText size={13} />
              原始事件 #{span.seqStart}
            </button>
          </div>
        </header>

        <div className="tr-insp-body">
          <section className="tr-insp-sec">
            <div className="tr-insp-sec-head">
              <b>输入参数 (Input)</b>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => void copy('in', inputText, '已复制输入参数')}>
                {copiedKey === 'in' ? <Check size={12} /> : <Copy size={12} />}
                复制
              </button>
            </div>
            <pre className="tr-json-pre mono">{inputText}</pre>
          </section>
          <section className="tr-insp-sec">
            <div className="tr-insp-sec-head">
              <b>返回输出 (Output)</b>
              {outputText && (
                <button type="button" className="btn btn-xs btn-ghost" onClick={() => void copy('out', outputText, '已复制输出')}>
                  {copiedKey === 'out' ? <Check size={12} /> : <Copy size={12} />}
                  复制
                </button>
              )}
            </div>
            {outputText ? (
              <pre className="tr-json-pre mono">{outputText.length > 16000 ? `${outputText.slice(0, 16000)}\n…（共 ${outputText.length} 字，已截断预览）` : outputText}</pre>
            ) : (
              <p className="faint">该工具未返回文本输出。</p>
            )}
          </section>
        </div>
      </div>
    )
  }

  if (selection.kind === 'invocation') {
    const att = node.attempts.find((a) => a.attempt === selection.attempt)
    const inv = att?.invocations.find((i) => i.id === selection.invId)
    if (!inv) return <EmptyState icon={Cpu} title="未找到所选调用" />
    const totalTok = inv.tokens ? inv.tokens.input + inv.tokens.output : 0
    const ctxPct = inv.contextWindow && inv.contextPeak ? Math.round((inv.contextPeak / inv.contextWindow) * 100) : undefined
    const failedTools = inv.toolSpans.filter((s) => s.ok === false)
    const thoughts = inv.messages.filter((m) => m.kind === 'thought')
    const replies = inv.messages.filter((m) => m.kind === 'reply' || m.role === 'assistant')
    return (
      <div className="tr-insp">
        <header className="tr-insp-head">
          <div className="tr-insp-title-row">
            <span className="tr-kind-tag is-llm">LLM</span>
            <b>{inv.harness}{inv.model ? ` · ${inv.model}` : ''}</b>
            {inv.outcome === 'ok' && <span className="tr-pill ok">成功</span>}
            {inv.outcome === 'error' && <span className="tr-pill fail">失败</span>}
            {inv.outcome === 'cancelled' && <span className="tr-pill warn">已取消</span>}
            {inv.fallbackIndex > 0 && <span className={`tr-pill${inv.signals.some((s) => s.kind === 'fallback') ? ' warn' : ''}`}>备用 #{inv.fallbackIndex}</span>}
          </div>
          <div className="tr-insp-meta mono faint">
            <span>第 {inv.attempt} 次尝试</span>
            <span>·</span>
            <span>{fmtTime(inv.startedAt)}{inv.endedAt ? ` → ${fmtTime(inv.endedAt)}` : ''}</span>
            {inv.durationMs !== undefined && <><span>·</span><span>{fmtDuration(inv.durationMs)}</span></>}
            {totalTok > 0 && <><span>·</span><span>{fmtTokens(totalTok)} tok</span></>}
            {ctxPct !== undefined && <><span>·</span><span>上下文 {ctxPct}%</span></>}
          </div>
          <div className="tr-insp-actions">
            {openSessionBtn}
            <Link className="btn btn-xs" to={labLink({ kind: 'node', runId: trace.runId, nodeId: node.nodeId }, inv.id)}>从这次调用回放</Link>
            {inv.promptSeq !== undefined && (
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => setQuery({ node: node.nodeId, dtab: 'trace', seq: String(inv.promptSeq) })}>
                <FileCode2 size={13} />
                看完整 Prompt
              </button>
            )}
          </div>
        </header>

        <div className="tr-insp-body">
          {inv.error && <div className="tr-err-box mono">{inv.error}</div>}
          <div className="tr-insp-kpis">
            <div><span className="faint">工具调用</span><b className="mono num">{inv.toolSpans.length}</b></div>
            <div><span className="faint">失败工具</span><b className={`mono num${failedTools.length ? ' is-fail' : ''}`}>{failedTools.length}</b></div>
            <div><span className="faint">思考段落</span><b className="mono num">{thoughts.length}</b></div>
            <div><span className="faint">回复段落</span><b className="mono num">{replies.length}</b></div>
          </div>

          {inv.signals.length > 0 && (
            <section className="tr-insp-sec">
              <div className="tr-insp-sec-head"><b>关键信号 ({inv.signals.length})</b></div>
              <SignalList signals={inv.signals} />
            </section>
          )}

          {failedTools.length > 0 && (
            <section className="tr-insp-sec">
              <div className="tr-insp-sec-head"><b>异常/失败工具 ({failedTools.length})</b></div>
              <div className="tr-insp-fail-list">
                {failedTools.slice(0, 10).map((ft) => {
                  const idx = inv.toolSpans.indexOf(ft)
                  const act = toolAction(ft.tool, ft.input, ft.output, ft.ok)
                  return (
                    <button
                      key={`${ft.seqStart}-${idx}`}
                      type="button"
                      className="tr-insp-fail-btn"
                      onClick={() => onSelect({ kind: 'tool', nodeId: node.nodeId, attempt: inv.attempt, invId: inv.id, toolIdx: idx })}
                    >
                      <XCircle size={13} />
                      <span>{act.verb}</span>
                      <span className="mono truncate">{act.target || ft.tool}</span>
                      <span className="mono faint">#{ft.seqStart}</span>
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          {replies.length > 0 && (
            <section className="tr-insp-sec">
              <div className="tr-insp-sec-head"><b>Agent 回复 ({replies.length})</b></div>
              {replies.map((r) => (
                <div key={r.seq} className="tr-insp-md">
                  <Markdown source={r.text} breaks />
                </div>
              ))}
            </section>
          )}

          {thoughts.length > 0 && (
            <section className="tr-insp-sec">
              <div className="tr-insp-sec-head">
                <Brain size={13} aria-hidden />
                <b>思考过程 ({thoughts.length})</b>
              </div>
              {thoughts.slice(-12).map((th) => (
                <details key={th.seq} className="tr-insp-thought">
                  <summary>
                    <span className="truncate">{th.text.replace(/\s+/g, ' ').slice(0, 120)}</span>
                    <span className="mono faint">#{th.seq}</span>
                  </summary>
                  <pre className="tr-pre">{th.text}</pre>
                </details>
              ))}
            </section>
          )}
        </div>
      </div>
    )
  }

  // Node Inspector
  const st = nodeStatusMeta(node.status, node.waiting)
  return (
    <div className="tr-insp">
      <header className="tr-insp-head">
        <div className="tr-insp-title-row">
          <span className="tr-kind-tag is-node">NODE</span>
          <b>{node.title}</b>
          <StatusBadge meta={st} subtle />
        </div>
        <div className="tr-insp-meta mono faint">
          <span>{node.nodeId}</span>
          {node.role && <><span>·</span><span>{node.role}</span></>}
          <span>·</span>
          <span>有效 {fmtDuration(node.activeMs)}</span>
          {node.toolCallCount > 0 && <><span>·</span><span>{node.toolCallCount} 工具</span></>}
          {node.tokens > 0 && <><span>·</span><span>{fmtTokens(node.tokens)} tok</span></>}
        </div>
        <div className="tr-insp-actions">
          {openSessionBtn}
          <button type="button" className="btn btn-xs btn-ghost" onClick={() => setQuery({ node: node.nodeId, dtab: 'overview' })}>
            节点详情抽屉
          </button>
          <button type="button" className="btn btn-xs btn-ghost" onClick={() => setQuery({ node: node.nodeId, dtab: 'trace' })}>
            <ScrollText size={13} />
            原始事件
          </button>
        </div>
      </header>

      <div className="tr-insp-body">
        {node.error && <div className="tr-err-box mono">{node.error}</div>}
        {node.summary && (
          <section className="tr-insp-sec">
            <div className="tr-insp-sec-head"><b>节点小结</b></div>
            <p className="tr-insp-text">{node.summary}</p>
          </section>
        )}
        {node.bottlenecks.length > 0 && (
          <section className="tr-insp-sec">
            <div className="tr-insp-sec-head"><b>瓶颈与诊断 ({node.bottlenecks.length})</b></div>
            <div className="tr-node-bottlenecks">
              {node.bottlenecks.map((b, i) => (
                <div key={`${b.kind}-${i}`} className={`tr-b-chip is-${b.severity}`}>
                  <AlertTriangle />
                  <b>{BOTTLENECK_LABEL[b.kind]}</b>
                  <span>{b.summary}</span>
                </div>
              ))}
            </div>
          </section>
        )}
        {node.attempts.length > 0 && (
          <section className="tr-insp-sec">
            <div className="tr-insp-sec-head"><b>调用尝试 ({node.attempts.length})</b></div>
            <div className="tr-insp-att-list">
              {node.attempts.map((a) => {
                const inv = a.invocations.at(-1)
                return (
                  <button
                    key={a.attempt}
                    type="button"
                    className={`tr-insp-att-btn${a.status === 'failed' ? ' is-fail' : ''}`}
                    onClick={() => inv && onSelect({ kind: 'invocation', nodeId: node.nodeId, attempt: a.attempt, invId: inv.id })}
                  >
                    <span className="mono">第 {a.attempt} 次</span>
                    <span className="faint">{NODE_STATUS[a.status === 'running' ? 'running' : a.status].label}</span>
                    {inv && <span className="mono faint">{inv.harness} · {inv.toolSpans.length} 工具</span>}
                    {a.durationMs ? <span className="mono num faint">{fmtDuration(a.durationMs)}</span> : null}
                  </button>
                )
              })}
            </div>
          </section>
        )}
        {node.outputs.length > 0 && (
          <section className="tr-insp-sec">
            <div className="tr-insp-sec-head"><b>交付产物 ({node.outputs.length})</b></div>
            <div className="tr-outputs">
              {node.outputs.map((o) => (
                <span key={o.path} className="tr-out-chip mono">
                  {o.path}{o.version ? `@v${o.version}` : ''}
                </span>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}

/** 运行页顶层「轨迹」视图（?view=trace）：左瀑布树 + 右检视器 + 人类 / AI / OTel 三投影切换。 */
export function RunTraceView({ runId, liveTick, selected, toolbar }: { runId: string; liveTick: number; selected?: string; toolbar: ReactNode }) {
  const q = useAsync((s) => s.runTrace(runId), [runId])
  const reload = useRef(q.reload)
  reload.current = q.reload
  useEffect(() => {
    if (liveTick) reload.current()
  }, [liveTick])

  const [projection, setProjection] = useState<TraceProjection>('human')
  const [filter, setFilter] = useState<TraceMode>('all')
  const [search, setSearch] = useState('')
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set())
  const [expandedInvs, setExpandedInvs] = useState<Set<string>>(() => new Set())
  const [unboundedInvs, setUnboundedInvs] = useState<Set<string>>(() => new Set())
  const [selection, setSelection] = useState<SelectedSpan | null>(selected ? { kind: 'node', nodeId: selected } : null)

  const trace: RunExecutionTrace | undefined = q.data

  // 初始化默认展开与选中节点
  useEffect(() => {
    if (!trace) return
    setExpandedNodes((prev) => {
      if (prev.size > 0) return prev
      const next = new Set<string>()
      if (selected) next.add(selected)
      for (const n of trace.nodes) {
        if (n.status === 'failed' || n.status === 'blocked' || n.status === 'running' || n.bottlenecks.some((b) => b.severity === 'critical')) {
          next.add(n.nodeId)
        }
      }
      if (!next.size && trace.nodes[0]) next.add(trace.nodes[0].nodeId)
      return next
    })
    setSelection((cur) => {
      if (cur && trace.nodes.some((n) => n.nodeId === cur.nodeId)) return cur
      const pick = (selected && trace.nodes.find((n) => n.nodeId === selected))
        ?? trace.nodes.find((n) => n.status === 'failed' || n.status === 'running')
        ?? trace.nodes[0]
      return pick ? { kind: 'node', nodeId: pick.nodeId } : null
    })
  }, [trace, selected])

  const visibleNodes = useMemo(() => {
    if (!trace) return []
    const needle = search.trim().toLowerCase()
    return trace.nodes.filter((n) => {
      if (filter === 'issues') {
        const has = n.bottlenecks.length > 0 || n.status === 'failed' || n.status === 'blocked' || n.status === 'waiting_human'
          || n.attempts.some((a) => a.invocations.some((i) => i.signals.some((s) => s.tone === 'error' || s.tone === 'warn') || i.toolSpans.some((s) => s.ok !== true)))
        if (!has) return false
      } else if (filter === 'tools' && n.toolCallCount === 0 && n.fallbackCount === 0) {
        return false
      }
      if (!needle) return true
      if (n.nodeId.toLowerCase().includes(needle) || n.title.toLowerCase().includes(needle)) return true
      return n.attempts.some((a) => a.invocations.some((i) =>
        i.harness.toLowerCase().includes(needle)
        || i.toolSpans.some((t) => t.tool.toLowerCase().includes(needle) || t.input.toLowerCase().includes(needle)),
      ))
    })
  }, [trace, filter, search])

  if (q.error && !trace) return <ErrorState error={q.error} onRetry={q.reload} />

  const runStartMs = trace ? Date.parse(trace.startedAt) : 0
  const runTotalMs = Math.max(trace?.totalMs ?? 1, 1)
  const activePct = trace && trace.totalMs > 0 ? Math.min(100, Math.round((trace.activeMs / trace.totalMs) * 100)) : 0
  const waitPct = trace && trace.totalMs > 0 ? Math.min(100 - activePct, Math.round((trace.waitMs / trace.totalMs) * 100)) : 0
  const needle = search.trim().toLowerCase()

  const toggleNode = (id: string) => setExpandedNodes((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const toggleInv = (id: string) => setExpandedInvs((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  return (
    <div className="tr-page">
      <div className="tr-topbar">
        {toolbar}
        <Segmented<TraceProjection>
          size="sm"
          ariaLabel="轨迹视角投影"
          value={projection}
          onChange={setProjection}
          options={[
            { value: 'human', label: '人类瀑布树', icon: ListTree },
            { value: 'ai', label: 'AI 轨迹视图', icon: Brain },
            { value: 'otel', label: 'OTel Span', icon: Code2 },
          ]}
        />
        {projection === 'human' && (
          <>
            <Segmented<TraceMode>
              size="sm"
              ariaLabel="筛选轨迹"
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: `全部${trace ? ` (${trace.nodes.length})` : ''}`, icon: Filter },
                { value: 'issues', label: `卡点${trace ? ` (${trace.bottlenecks.length})` : ''}`, icon: Flame },
                { value: 'tools', label: '工具', icon: Wrench },
              ]}
            />
            <label className="tr-search">
              <Search size={13} aria-hidden />
              <input
                type="search"
                placeholder="搜节点 / 工具 / 路径…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          </>
        )}
        <span style={{ flex: 1 }} />
        {trace && <ExportTraceButton runId={runId} title={`${trace.requirementId} · ${trace.workflowTitle}`} />}
      </div>

      {!trace ? (
        <div className="tr-loading">
          <Skeleton h={64} />
          <Skeleton h={260} />
        </div>
      ) : projection === 'ai' ? (
        <AiTracePanel
          runId={runId}
          focusNodeId={selection?.nodeId ?? selected}
          onClearFocus={() => setSelection(null)}
          onLocateSeq={(nodeId, seq) => setQuery({ node: nodeId, dtab: 'trace', seq: String(seq) })}
        />
      ) : projection === 'otel' ? (
        <OtelTracePanel runId={runId} />
      ) : (
        <div className="tr-workbench">
          {/* 顶部紧凑耗时与卡点带 */}
          <section className="tr-kpi-strip">
            <div className="tr-kpi-inline">
              <span>总跨度 <b className="mono num">{fmtDuration(trace.totalMs)}</b></span>
              <span>有效 <b className="mono num is-ok">{fmtDuration(trace.activeMs)}</b></span>
              <span>等待 <b className={`mono num${trace.waitMs > 300_000 ? ' is-warn' : ''}`}>{fmtDuration(Math.max(trace.waitMs, trace.idleGapMs))}</b></span>
              <span>工具 <b className="mono num">{trace.toolCallCount}</b></span>
              <span>切换 <b className={`mono num${trace.fallbackCount > 0 ? ' is-warn' : ''}`}>{trace.fallbackCount}</b></span>
              <span>Token <b className="mono num">{fmtTokens(trace.totalTokens)}</b></span>
            </div>
            <div className="tr-ratio-bar tr-ratio-slim" title={`有效执行 ${activePct}% · 人工等待 ${waitPct}%`}>
              <i className="tr-ratio-active" style={{ width: `${activePct}%` }} />
              <i className="tr-ratio-wait" style={{ width: `${waitPct}%` }} />
            </div>
            {trace.bottlenecks.length > 0 && (
              <div className="tr-bottleneck-inline">
                <Flame size={13} aria-hidden />
                {trace.bottlenecks.slice(0, 5).map((b, i) => (
                  <button
                    key={`${b.nodeId}-${b.kind}-${i}`}
                    type="button"
                    className={`tr-b-btn is-${b.severity}`}
                    onClick={() => {
                      setExpandedNodes((prev) => new Set(prev).add(b.nodeId))
                      setSelection({ kind: 'node', nodeId: b.nodeId })
                    }}
                  >
                    <span className="mono">{b.nodeId.split('/').at(-1)}</span>
                    <b>{BOTTLENECK_LABEL[b.kind]}</b>
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* 左瀑布树 + 右 Span 检视器 */}
          <div className="tr-split">
            <div className="tr-waterfall" aria-label="Span 瀑布树">
              {visibleNodes.length === 0 ? (
                <EmptyState icon={CheckCircle2} title="没有匹配的轨迹节点" body="调整筛选条件或清空搜索查看全部轨迹。" />
              ) : (
                visibleNodes.map((n) => {
                  const nodeOpen = expandedNodes.has(n.nodeId)
                  const nodeSelected = selection?.kind === 'node' && selection.nodeId === n.nodeId
                  const st = nodeStatusMeta(n.status, n.waiting)
                  const nStart = n.startedAt ? Math.max(0, Date.parse(n.startedAt) - runStartMs) : 0
                  const nLeft = Math.min(94, (nStart / runTotalMs) * 100)
                  const nWidth = Math.max(2, Math.min(100 - nLeft, (Math.max(n.activeMs || n.totalMs, 100) / runTotalMs) * 100))
                  return (
                    <div key={n.nodeId} className="tr-wf-group">
                      <div
                        className={`tr-wf-row is-node${nodeSelected ? ' is-selected' : ''}${n.status === 'failed' ? ' is-fail' : ''}`}
                        onClick={() => setSelection({ kind: 'node', nodeId: n.nodeId })}
                      >
                        <button
                          type="button"
                          className="tr-wf-toggle"
                          aria-label={nodeOpen ? '折叠节点' : '展开节点'}
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleNode(n.nodeId)
                          }}
                        >
                          {nodeOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </button>
                        <i className="tr-dot" style={{ background: toneVar(st.tone) }} />
                        <span className="tr-kind-tag is-node">NODE</span>
                        <span className="tr-wf-name truncate" title={`${n.title} (${n.nodeId})`}>{n.title}</span>
                        {n.toolCallCount > 0 && <span className="tr-wf-cnt mono faint">{n.toolCallCount}</span>}
                        <span className="tr-bar-track" aria-hidden="true">
                          <i className="tr-bar-fill" style={{ left: `${nLeft}%`, width: `${nWidth}%` }} />
                        </span>
                        <span className="tr-wf-dur mono num">{fmtDuration(n.activeMs || n.totalMs)}</span>
                      </div>

                      {nodeOpen && n.attempts.map((att) => (
                        <div key={att.attempt} className="tr-wf-att">
                          {n.attempts.length > 1 && (
                            <div className="tr-wf-att-label mono faint">
                              第 {att.attempt} 次尝试 · {NODE_STATUS[att.status === 'running' ? 'running' : att.status].label}
                              {att.durationMs ? ` · ${fmtDuration(att.durationMs)}` : ''}
                            </div>
                          )}
                          {att.invocations.map((inv) => {
                            const invOpen = expandedInvs.has(inv.id)
                            const invSelected = selection?.kind === 'invocation' && selection.invId === inv.id
                            const invBase = Date.parse(inv.startedAt)
                            const invMax = Math.max(inv.durationMs ?? 1000, 1000)
                            const filteredTools = inv.toolSpans
                              .map((span, idx) => ({ span, idx }))
                              .filter(({ span }) => {
                                if (filter === 'issues' && span.ok === true && !span.long) return false
                                if (needle && !span.tool.toLowerCase().includes(needle) && !span.input.toLowerCase().includes(needle)) return false
                                return true
                              })
                            const showAll = unboundedInvs.has(inv.id)
                            const shownTools = showAll ? filteredTools : filteredTools.slice(0, TOOL_PAGE_SIZE)
                            return (
                              <div key={inv.id} className="tr-wf-inv-group">
                                <div
                                  className={`tr-wf-row is-inv${invSelected ? ' is-selected' : ''}${inv.outcome === 'error' ? ' is-fail' : ''}`}
                                  onClick={() => setSelection({ kind: 'invocation', nodeId: n.nodeId, attempt: att.attempt, invId: inv.id })}
                                >
                                  <button
                                    type="button"
                                    className="tr-wf-toggle"
                                    aria-label={invOpen ? '折叠调用' : '展开工具'}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      toggleInv(inv.id)
                                    }}
                                  >
                                    {filteredTools.length > 0 ? (invOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : <span style={{ width: 13 }} />}
                                  </button>
                                  <i className="tr-inv-swatch" style={{ background: harnessHue(inv.harness) }} />
                                  <span className="tr-kind-tag is-llm">LLM</span>
                                  <span className="tr-wf-name mono truncate">{inv.harness}{inv.model ? ` · ${inv.model}` : ''}</span>
                                  {inv.toolSpans.length > 0 && <span className="tr-wf-cnt mono faint">{inv.toolSpans.length}</span>}
                                  <span className="tr-wf-dur mono num">{inv.durationMs !== undefined ? fmtDuration(inv.durationMs) : '—'}</span>
                                </div>

                                {invOpen && shownTools.map(({ span, idx }) => {
                                  const act = toolAction(span.tool, span.input, span.output, span.ok)
                                  const tSelected = selection?.kind === 'tool' && selection.invId === inv.id && selection.toolIdx === idx
                                  const tOff = Math.max(0, Date.parse(span.startedAt) - invBase)
                                  const tLeft = Math.min(94, (tOff / invMax) * 100)
                                  const tWidth = Math.max(2, Math.min(100 - tLeft, (Math.max(span.durationMs ?? 80, 80) / invMax) * 100))
                                  return (
                                    <div
                                      key={`${span.seqStart}-${idx}`}
                                      className={`tr-wf-row is-tool${tSelected ? ' is-selected' : ''}${span.ok === false ? ' is-fail' : ''}`}
                                      onClick={() => setSelection({ kind: 'tool', nodeId: n.nodeId, attempt: att.attempt, invId: inv.id, toolIdx: idx })}
                                    >
                                      <span className="tr-kind-tag is-tool">TOOL</span>
                                      <span className="tr-wf-verb">{act.verb}</span>
                                      <span className="tr-wf-name mono truncate" title={span.input}>{act.target || span.tool}</span>
                                      {span.ok === false && <span className="tr-pill fail">败</span>}
                                      <span className="tr-bar-track" aria-hidden="true">
                                        <i className="tr-bar-fill" style={{ left: `${tLeft}%`, width: `${tWidth}%` }} />
                                      </span>
                                      <span className="tr-wf-dur mono num">{span.durationMs !== undefined ? fmtDuration(span.durationMs) : '—'}</span>
                                    </div>
                                  )
                                })}

                                {invOpen && !showAll && filteredTools.length > TOOL_PAGE_SIZE && (
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-ghost tr-wf-more"
                                    onClick={() => setUnboundedInvs((prev) => new Set(prev).add(inv.id))}
                                  >
                                    展开其余 {filteredTools.length - TOOL_PAGE_SIZE} 条工具 Span
                                  </button>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      ))}
                    </div>
                  )
                })
              )}
            </div>

            <aside className="tr-inspector" aria-label="Span 详情检视器">
              <SpanInspector trace={trace} selection={selection} onSelect={setSelection} />
            </aside>
          </div>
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
      <BookmarkPlus size={13} />
      {busy ? '沉淀中' : '沉淀为回归用例'}
    </button>
  )
}
