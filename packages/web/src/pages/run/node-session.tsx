import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  FileDiff,
  FileText,
  History,
  Laptop,
  Layers,
  ListChecks,
  Maximize2,
  MessagesSquare,
  RotateCcw,
  ScrollText,
  Send,
  Square,
  Terminal,
  Wrench,
  Zap,
} from 'lucide-react'
import type {
  NodeDetail,
  NodeFollowupMode,
  NodeFollowupTool,
  NodeSessionInput,
  NodeSessionMode,
  NodeSessionThreadView,
} from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { ActionRow } from '../../components/action-row'
import { AgentMark, markOf } from '../../components/agent-mark'
import { EmptyState, ErrorState, Segmented, Skeleton, Switch, toast } from '../../components/ui'
import { toolAction } from '../../lib/actions'
import { fmtDuration, fmtTime, fmtTokens } from '../../lib/format'
import { Markdown } from '../../lib/markdown'
import { setQuery } from '../../lib/router'
import { sessionReceipts } from './session-receipts'
import { buildSessionViewModel, type SessionItem, type SessionToolItem, type WorkStep } from './session-turns'
import './node-session.css'

function ToolRawDetail({ input, output }: { input: string; output?: string }) {
  return (
    <div className="ns-tool-raw">
      <div className="section-label">输入</div>
      <pre className="mono">{input.length > 4000 ? `${input.slice(0, 4000)}…` : input}</pre>
      {output !== undefined && (
        <>
          <div className="section-label">输出</div>
          <pre className="mono">{output.length > 4000 ? `${output.slice(0, 4000)}…` : output}</pre>
        </>
      )}
    </div>
  )
}

function FollowupToolList({ tools, live }: { tools: NodeFollowupTool[]; live: boolean }) {
  const [open, setOpen] = useState<string | undefined>()
  if (!tools.length) return null
  return (
    <ul className="act-list ns-tools" aria-label="本轮工具调用">
      {tools.map((t) => {
        const action = toolAction(t.tool, t.input, t.output, t.ok)
        const state = t.ok === undefined ? (live ? 'running' : 'stopped') : t.ok ? 'done' : 'failed'
        return (
          <ActionRow
            key={t.id}
            action={action}
            state={state}
            ms={t.ms}
            animate={live}
            open={open === t.id}
            onToggle={() => setOpen((v) => (v === t.id ? undefined : t.id))}
          >
            <ToolRawDetail input={t.input} output={t.output} />
          </ActionRow>
        )
      })}
    </ul>
  )
}

function WorkActivityGroup({
  item,
  nodeId,
  defaultOpen,
}: {
  item: Extract<SessionItem, { kind: 'work' }>
  nodeId: string
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const [openTool, setOpenTool] = useState<string | undefined>()

  // 折叠态下，如果正在运行或刚失败，仍露出最近 1–2 条关键步骤（Codex App 风格）
  const previewSteps = useMemo(() => {
    if (open) return []
    const active = item.steps.filter((s) => s.kind === 'tool' && (s.tool.running || s.tool.ok === false))
    if (active.length) return active.slice(-2)
    if (item.running) return item.steps.slice(-2)
    return []
  }, [open, item.steps, item.running])

  const renderStep = (step: WorkStep, idx: number) => {
    if (step.kind === 'thought') {
      const preview = step.text.replace(/\s+/g, ' ')
      return (
        <details key={`th-${step.seq}-${idx}`} className="ns-thought-row">
          <summary>
            <Brain size={13} aria-hidden />
            <span className="ns-thought-preview truncate">{preview.length > 140 ? `${preview.slice(0, 140)}…` : preview}</span>
            <button
              type="button"
              className="btn btn-xs btn-ghost mono ns-seq-chip"
              onClick={(e) => {
                e.preventDefault()
                setQuery({ view: 'trace', node: nodeId, seq: String(step.seq) })
              }}
            >
              #{step.seq}
            </button>
          </summary>
          <div className="ns-thought-body">{step.text}</div>
        </details>
      )
    }
    if (step.kind === 'plan') {
      return (
        <div key={`pl-${step.seq}-${idx}`} className="ns-plan-row">
          <div className="ns-plan-head">
            <ListChecks size={13} aria-hidden />
            <b>{step.summary}</b>
          </div>
          {step.items?.length ? (
            <ul>
              {step.items.map((p, i) => (
                <li key={i} data-st={p.status}>
                  {p.status ? <span className="mono faint">[{p.status}]</span> : null} {p.title}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )
    }
    if (step.kind === 'system') {
      return (
        <div key={`sy-${step.seq}-${idx}`} className="ns-sys-inline">
          <span>{step.text}</span>
          <span className="mono faint">#{step.seq}</span>
        </div>
      )
    }
    const t: SessionToolItem = step.tool
    const action = toolAction(t.tool, t.input, t.output, t.ok)
    const state = t.running ? 'running' : t.ok === false ? 'failed' : t.ok === true ? 'done' : 'stopped'
    return (
      <ul key={t.id} className="act-list ns-tool-single">
        <ActionRow
          action={action}
          state={state}
          ms={t.ms}
          animate={t.running}
          open={openTool === t.id}
          onToggle={() => setOpenTool((cur) => (cur === t.id ? undefined : t.id))}
        >
          <ToolRawDetail input={t.input} output={t.output} />
        </ActionRow>
      </ul>
    )
  }

  return (
    <div className={`ns-work${item.running ? ' is-live' : ''}${item.failedCount > 0 ? ' has-fail' : ''}`}>
      <button type="button" className="ns-work-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="ns-work-chev">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
        <span className={item.running ? 'ns-work-summary shimmer-text' : 'ns-work-summary'}>{item.summary}</span>
        <span className="ns-work-count mono faint">{item.steps.length} 步</span>
      </button>
      {open ? (
        <div className="ns-work-steps">{item.steps.map(renderStep)}</div>
      ) : previewSteps.length > 0 ? (
        <div className="ns-work-preview">{previewSteps.map(renderStep)}</div>
      ) : null}
    </div>
  )
}

function LiveElapsed({ since, label }: { since: string; label: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const ms = Math.max(0, now - Date.parse(since))
  return (
    <div className="ns-live-status" role="status">
      <span className="shimmer-text">{label}</span>
      <span className="mono num faint">{fmtDuration(ms)}</span>
    </div>
  )
}

function shortId(id: string) {
  return id.length > 16 ? `${id.slice(0, 12)}…` : id
}

export function NodeSessionTab({
  d,
  runId,
  fullPage,
  diffOpen,
  onToggleDiff,
}: {
  d: NodeDetail
  runId: string
  fullPage?: boolean
  diffOpen?: boolean
  onToggleDiff?: () => void
}) {
  const ds = useSource()
  const nodeId = d.state.id
  const threadQuery = useAsync((s) => s.nodeSessionThread(runId, nodeId), [runId, nodeId, d.state.status, d.state.attempts])
  const liveQuery = useAsync((s) => (d.state.status === 'running' ? s.nodeSession(runId, nodeId) : Promise.resolve(null)), [runId, nodeId, d.state.status])
  const me = useAsync((s) => s.me(), [])

  const [streamed, setStreamed] = useState<NodeSessionThreadView | null>(null)
  const [draft, setDraft] = useState('')
  const [bound, setBound] = useState('')
  const [wait, setWait] = useState(true)
  const [steerMode, setSteerMode] = useState<NodeSessionMode>('queue')
  const [followupMode, setFollowupMode] = useState<NodeFollowupMode>('readonly')
  const [freshSession, setFreshSession] = useState(false)
  const [selectedAttempt, setSelectedAttempt] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const feedEnd = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setStreamed(null)
    setError('')
    setDraft('')
    setBound('')
    setFreshSession(false)
    setSelectedAttempt(null)
  }, [runId, nodeId])

  useEffect(() => {
    if (d.state.status !== 'running') return
    const timer = window.setInterval(liveQuery.reload, 1500)
    return () => window.clearInterval(timer)
  }, [runId, nodeId, d.state.status])

  useEffect(() => {
    return ds.subscribeNodeSession(runId, nodeId, (event) => {
      if (event.type === 'snapshot') {
        setStreamed(event.thread)
        return
      }
      if (event.type === 'turn') {
        setStreamed((prev) => {
          const base = prev ?? threadQuery.data
          if (!base) return prev
          const exists = base.turns.some((t) => t.id === event.turn.id)
          const turns = exists ? base.turns.map((t) => (t.id === event.turn.id ? event.turn : t)) : [...base.turns, event.turn]
          const nextRef = event.turn.sessionId && !event.turn.sessionId.includes('[REDACTED]')
            ? { harness: event.turn.harness, sessionId: event.turn.sessionId, ...(event.turn.deviceId ? { deviceId: event.turn.deviceId } : {}) }
            : base.sessionRef
          return {
            ...base,
            sessionRef: nextRef,
            activeTurnId: event.turn.status === 'running' ? event.turn.id : base.activeTurnId === event.turn.id ? undefined : base.activeTurnId,
            turns,
          }
        })
        return
      }
      if (event.type === 'done') threadQuery.reload()
    })
  }, [ds, runId, nodeId])

  const thread = streamed ?? threadQuery.data
  const liveTurn = d.state.status === 'running' ? (liveQuery.data ?? thread?.liveTurn ?? null) : null
  const ref = liveTurn ?? thread?.sessionRef ?? d.state.sessionRef
  const turns = thread?.turns ?? []
  const activeTurn = turns.find((t) => t.status === 'running')
  const isViewer = Boolean(me.data?.member && me.data.member.role === 'viewer')
  const canWrite = Boolean(me.data?.member && me.data.member.role !== 'viewer')

  const receipts = useMemo(() => sessionReceipts(d.events), [d.events])
  const vm = useMemo(() => buildSessionViewModel(d.events, d.state.status === 'running'), [d.events, d.state.status])
  const latestAttempt = vm.attempts.at(-1)
  const shownAttempt = selectedAttempt !== null
    ? vm.attempts.find((a) => a.attempt === selectedAttempt) ?? latestAttempt
    : latestAttempt
  const isShowingLatest = !shownAttempt || shownAttempt.attempt === latestAttempt?.attempt

  const lastTurn = turns.at(-1)
  useEffect(() => {
    if (lastTurn) feedEnd.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [lastTurn?.id, lastTurn?.status, lastTurn?.tools.length])

  async function copyText(id: string, value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedId(id)
      toast(label, { tone: 'success', duration: 2000 })
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1600)
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }

  async function sendLive(input: NodeSessionInput) {
    if (!liveTurn || busy) return
    setBusy(true)
    setError('')
    try {
      const { seq } = await ds.postNodeSession(runId, nodeId, liveTurn.token, input)
      setDraft('')
      setBound('')
      const title = 'release' in input ? '已交还工作流' : input.mode === 'steer' ? '已发送立即打断转向' : '纠偏已排队'
      toast(title, { body: `节点事件 #${seq}` })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
      liveQuery.reload()
    }
  }

  async function sendFollowup(text: string, forceFresh = false) {
    const clean = text.trim()
    if (!clean || busy || activeTurn) return
    setBusy(true)
    setError('')
    try {
      const { turn } = await ds.postNodeFollowup(runId, nodeId, {
        text: clean,
        mode: followupMode,
        freshSession: forceFresh || freshSession,
      })
      setDraft('')
      setStreamed((prev) => {
        const base = prev ?? threadQuery.data
        if (!base) return prev
        const turns = base.turns.some((t) => t.id === turn.id) ? base.turns : [...base.turns, turn]
        return { ...base, activeTurnId: turn.id, turns }
      })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function stopActive() {
    if (!activeTurn || stopping) return
    setStopping(true)
    try {
      await ds.stopNodeFollowup(runId, nodeId, activeTurn.id)
      toast('已请求停止本轮回复')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setStopping(false)
    }
  }

  const liveEnabled = Boolean(liveTurn && d.state.status === 'running' && !liveTurn.queuedSeq && canWrite && !liveQuery.error)
  const moved = Boolean(liveTurn && draft && bound && bound !== liveTurn.token)
  const followupEnabled = Boolean(thread?.canFollowup && canWrite && !activeTurn && !busy)
  const effectiveSteerMode: NodeSessionMode = liveTurn?.waitingUntil ? 'queue' : steerMode
  const changedFilesCount = d.changes?.files.length ?? 0

  const statusPill = liveTurn
    ? liveTurn.waitingUntil
      ? { label: '等待追问', tone: 'waiting' }
      : { label: '运行中', tone: 'running' }
    : activeTurn
      ? { label: '续聊回复中', tone: 'running' }
      : thread?.canFollowup
        ? thread.nativeResume && !freshSession
          ? { label: '可续原会话', tone: 'success' }
          : { label: '上下文续聊', tone: 'neutral' }
        : { label: '只读回看', tone: 'neutral' }

  const submitDraft = () => {
    const clean = draft.trim()
    if (!clean) return
    if (liveTurn) {
      if (liveEnabled && !moved) void sendLive({ text: clean, waitForReply: wait, mode: effectiveSteerMode })
      return
    }
    if (followupEnabled) void sendFollowup(clean)
  }

  return (
    <div className={`node-session${fullPage ? ' ns-full' : ' dpad'}`}>
      <header className="ns-topbar">
        <div className="ns-title-group">
          <AgentMark {...markOf(activeTurn ? 'running' : d.state.status)} role={d.role ?? (d.kind === 'judge' ? 'judge' : undefined)} size={24} />
          <b className="ns-title truncate">{d.title || d.role || 'Agent'}</b>
          <span className="ns-pill" data-tone={statusPill.tone}>{statusPill.label}</span>
          {ref && (
            <button
              type="button"
              className="ns-ref-btn mono"
              title={`点击复制会话 ID：${ref.harness} · ${ref.sessionId}${ref.deviceId ? ` · @${ref.deviceId}` : ''}`}
              onClick={() => void copyText('sid', ref.sessionId, '已复制会话 ID')}
            >
              <span>{ref.harness}</span>
              <span className="faint">·</span>
              <span>{shortId(ref.sessionId)}</span>
              {ref.deviceId && (
                <span className="ns-device">
                  <Laptop size={12} aria-hidden />
                  {ref.deviceId}
                </span>
              )}
            </button>
          )}
        </div>

        <div className="ns-actions">
          {vm.contextUsage && (
            <span
              className={`ns-ctx-pill mono num${(vm.contextUsage.pct ?? 0) >= 80 ? ' is-hot' : ''}`}
              title={`模型上下文占用：${vm.contextUsage.used.toLocaleString()}${vm.contextUsage.size ? ` / ${vm.contextUsage.size.toLocaleString()}` : ''} tokens`}
            >
              <Layers size={12} aria-hidden />
              {vm.contextUsage.pct !== undefined ? `${vm.contextUsage.pct}%` : fmtTokens(vm.contextUsage.used)}
              {vm.contextUsage.size ? <span className="faint"> · {fmtTokens(vm.contextUsage.used)}/{fmtTokens(vm.contextUsage.size)}</span> : null}
            </span>
          )}
          {fullPage && onToggleDiff && changedFilesCount > 0 && (
            <button
              type="button"
              className={`btn btn-xs${diffOpen ? ' btn-primary' : ' btn-ghost'}`}
              onClick={onToggleDiff}
              title="查看该节点改动的文件 Diff"
            >
              <FileDiff size={13} />
              改动 {changedFilesCount}
            </button>
          )}
          {thread?.resumeCommand && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title={`复制并在本地终端接管会话：${thread.resumeCommand}`}
              onClick={() => void copyText('resume-cmd', thread.resumeCommand!, '已复制终端接管命令')}
            >
              {copiedId === 'resume-cmd' ? <Check size={13} /> : <Terminal size={13} />}
              终端接管
            </button>
          )}
          {!fullPage && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title="在完整会话工作台打开"
              onClick={() => setQuery({ view: 'sessions', node: nodeId, dtab: undefined })}
            >
              <Maximize2 size={13} />
              放大
            </button>
          )}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setQuery({ view: 'trace', node: nodeId, dtab: undefined })}
          >
            <ScrollText size={13} />
            Trace
          </button>
        </div>
      </header>

      {vm.attempts.length > 1 && shownAttempt && (
        <div className="ns-attempts-bar" aria-label="执行尝试切换">
          <History size={13} aria-hidden />
          <span className="faint">共 {vm.attempts.length} 次尝试：</span>
          <div className="ns-attempt-pills">
            {vm.attempts.map((a) => {
              const on = a.attempt === shownAttempt.attempt
              return (
                <button
                  key={a.attempt}
                  type="button"
                  className={`ns-att-pill mono num${on ? ' is-on' : ''}${a.status === 'failed' ? ' is-fail' : ''}`}
                  onClick={() => setSelectedAttempt(a.attempt === latestAttempt?.attempt ? null : a.attempt)}
                  title={`第 ${a.attempt} 次尝试 · ${a.toolCount} 个工具 · ${a.replyCount} 条回复`}
                >
                  #{a.attempt}
                  {a.attempt === latestAttempt?.attempt ? ' 最新' : ''}
                </button>
              )
            })}
          </div>
        </div>
      )}

      <div className="ns-feed" aria-label="节点会话记录">
        <div className="ns-thread-inner">
          {threadQuery.error && !thread && <ErrorState error={threadQuery.error} onRetry={threadQuery.reload} />}
          {!thread && !threadQuery.error && (
            <div className="ns-skeleton">
              <Skeleton w="40%" h={14} />
              <Skeleton w="82%" h={42} />
            </div>
          )}

          {(!shownAttempt || shownAttempt.items.length === 0) && turns.length === 0 && thread && (
            <EmptyState
              compact
              icon={MessagesSquare}
              title="暂无会话记录"
              body={thread.canFollowup ? '直接在下方发消息，即可与该节点执行者对话。' : '执行器上报思考、工具操作或回复后，会按回合出现在这里。'}
            />
          )}

          {shownAttempt && shownAttempt.items.length > 0 && (
            <div className="ns-stream">
              {shownAttempt.items.map((item, idx) => {
                if (item.kind === 'prompt') {
                  const title = item.text.match(/^节点纠偏 #\d+/)?.[0] ?? '任务指令 Prompt'
                  return (
                    <details key={`p-${item.seq}`} className="ns-prompt-pill">
                      <summary>
                        <FileText size={13} aria-hidden />
                        <span>{title}</span>
                        <span className="mono faint">{fmtTime(item.ts)} · #{item.seq}</span>
                      </summary>
                      <pre className="ns-pre">{item.text}</pre>
                    </details>
                  )
                }

                if (item.kind === 'human') {
                  const receipt = receipts.get(item.seq) ?? (liveTurn?.queuedSeq === item.seq ? (liveTurn.queuedMode === 'steer' ? '正在打断当前回合' : '等待投递') : '尚无执行器回执')
                  return (
                    <div key={`h-${item.seq}`} className="ns-user-turn">
                      <div className="ns-user-bubble">{item.text}</div>
                      <div className="ns-user-meta">
                        <span>{item.actorId}</span>
                        <span className="ns-receipt-dot">{receipt}</span>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost mono"
                          onClick={() => setQuery({ view: 'trace', node: nodeId, seq: String(item.seq) })}
                        >
                          {fmtTime(item.ts)} · #{item.seq}
                        </button>
                      </div>
                    </div>
                  )
                }

                if (item.kind === 'work') {
                  const isLast = idx === shownAttempt.items.length - 1
                  return <WorkActivityGroup key={item.id} item={item} nodeId={nodeId} defaultOpen={isLast && item.steps.length <= 6} />
                }

                return (
                  <article key={`r-${item.seq}`} className="ns-assistant-turn">
                    <div className="ns-md">
                      <Markdown source={item.text} breaks />
                    </div>
                    <div className="ns-assistant-foot">
                      <span className="mono faint">{fmtTime(item.ts)}</span>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        title="复制回复"
                        onClick={() => void copyText(`r-${item.seq}`, item.text, '已复制回复')}
                      >
                        {copiedId === `r-${item.seq}` ? <Check size={12} /> : <Copy size={12} />}
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost mono"
                        title="在 Trace 中定位"
                        onClick={() => setQuery({ view: 'trace', node: nodeId, seq: String(item.seq) })}
                      >
                        #{item.seq}
                      </button>
                    </div>
                  </article>
                )
              })}

              {shownAttempt.status === 'failed' && shownAttempt.error && (
                <div className="ns-attempt-err" role="alert">
                  <b>第 {shownAttempt.attempt} 次尝试失败：</b>
                  <span>{shownAttempt.error}</span>
                </div>
              )}
            </div>
          )}

          {isShowingLatest && turns.length > 0 && (
            <>
              <div className="ns-divider" role="separator">
                <span>派生续聊 · 不改动原运行审计</span>
              </div>
              <div className="ns-stream">
                {turns.map((turn) => {
                  const live = turn.status === 'running'
                  const tokens = turn.usage ? turn.usage.inputTokens + turn.usage.outputTokens : undefined
                  return (
                    <div key={turn.id} className="ns-followup-turn">
                      <div className="ns-user-turn">
                        <div className="ns-user-bubble">{turn.userText}</div>
                        <div className="ns-user-meta">
                          <span>{turn.actor.id}</span>
                          <span>{turn.mode === 'readonly' ? '只读' : '工作区'}</span>
                          <span>{turn.resumed ? '续接原会话' : '上下文续聊'}</span>
                          <span className="mono">{fmtTime(turn.createdAt)}</span>
                        </div>
                      </div>

                      <article className="ns-assistant-turn">
                        {turn.thinking && (
                          <details className="ns-thought-row">
                            <summary>
                              <Brain size={13} aria-hidden />
                              <span className="ns-thought-preview truncate">{turn.thinking.replace(/\s+/g, ' ').slice(0, 140)}</span>
                            </summary>
                            <div className="ns-thought-body">{turn.thinking}</div>
                          </details>
                        )}

                        <FollowupToolList tools={turn.tools} live={live} />

                        {turn.reply && (
                          <div className="ns-md">
                            <Markdown source={turn.reply} breaks />
                          </div>
                        )}

                        {live && (
                          <LiveElapsed
                            since={turn.createdAt}
                            label={turn.reply ? '回复生成中' : turn.resumed ? '原会话思考中' : '上下文思考中'}
                          />
                        )}

                        {turn.status === 'stopped' && <p className="ns-turn-note faint">{turn.error ?? '已停止本轮回复'}</p>}

                        {turn.status === 'error' && (
                          <div className="ns-turn-error" role="alert">
                            <span>{turn.error ?? '本轮回复失败'}</span>
                            {turn.resumed && thread?.canFollowup && canWrite && !activeTurn && (
                              <button type="button" className="btn btn-xs" onClick={() => void sendFollowup(turn.userText, true)}>
                                <RotateCcw size={12} />
                                改用节点上下文重发
                              </button>
                            )}
                          </div>
                        )}

                        {!live && (
                          <div className="ns-assistant-foot">
                            <span className="mono faint">
                              {turn.harness}
                              {turn.model ? ` · ${turn.model}` : ''}
                              {turn.deviceId ? ` · @${turn.deviceId}` : ''}
                              {tokens !== undefined ? ` · ${fmtTokens(tokens)} tok` : ''}
                            </span>
                            {turn.reply && (
                              <button
                                type="button"
                                className="btn btn-xs btn-ghost"
                                title="复制回复"
                                onClick={() => void copyText(turn.id, turn.reply, '已复制回复')}
                              >
                                {copiedId === turn.id ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            )}
                          </div>
                        )}
                      </article>
                    </div>
                  )
                })}
              </div>
            </>
          )}
          <div ref={feedEnd} />
        </div>
      </div>

      <section className="ns-composer-wrap" aria-label="发送节点对话">
        <div className="ns-thread-inner">
          {liveTurn ? (
            <form
              className="ns-composer-card"
              onSubmit={(e) => {
                e.preventDefault()
                submitDraft()
              }}
            >
              <textarea
                aria-label="给运行中执行者的消息"
                placeholder={
                  liveTurn.queuedSeq
                    ? liveTurn.queuedMode === 'steer'
                      ? `插话 #${liveTurn.queuedSeq} 已触发中断，等待执行器切入新回合…`
                      : `消息 #${liveTurn.queuedSeq} 已排队，等待本轮结束切入…`
                    : effectiveSteerMode === 'steer'
                      ? '立即打断当前思考/工具，告诉执行者下一步改做什么… (⌘+Enter 发送)'
                      : '补充要求或指出跑偏点，将在本轮结束后注入原会话… (⌘+Enter 发送)'
                }
                rows={2}
                maxLength={4000}
                disabled={!liveEnabled || busy}
                value={draft}
                onChange={(e) => {
                  if (!draft) setBound(liveTurn.token)
                  setDraft(e.target.value)
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    submitDraft()
                  }
                }}
              />
              <div className="ns-composer-bar">
                <Segmented<NodeSessionMode>
                  size="sm"
                  ariaLabel="发送时机"
                  value={effectiveSteerMode}
                  onChange={setSteerMode}
                  options={[
                    { value: 'queue', label: '本轮后排队', icon: MessagesSquare },
                    { value: 'steer', label: '立即打断', icon: Zap, disabled: Boolean(liveTurn.waitingUntil) },
                  ]}
                />
                <label className="ns-wait-toggle">
                  <Switch on={wait} label="回复后等我 5 分钟" onChange={setWait} disabled={!liveEnabled || busy} />
                  <span>等我 5 分钟</span>
                </label>
                {liveTurn.waitingUntil && (
                  <button type="button" className="btn btn-xs" disabled={!liveEnabled || busy} onClick={() => void sendLive({ release: true })}>
                    交还流程
                  </button>
                )}
                <button className="btn btn-primary btn-sm ns-send" disabled={!liveEnabled || busy || moved || !draft.trim()}>
                  {effectiveSteerMode === 'steer' ? <Zap size={13} /> : <Send size={13} />}
                  {effectiveSteerMode === 'steer' ? '打断转向' : '发送'}
                </button>
              </div>
              {moved && (
                <div className="ns-composer-notice">
                  执行轮次已变更。
                  <button type="button" className="btn btn-xs" onClick={() => setBound(liveTurn.token)}>
                    用于当前轮次
                  </button>
                </div>
              )}
            </form>
          ) : thread?.canFollowup ? (
            <form
              className="ns-composer-card"
              onSubmit={(e) => {
                e.preventDefault()
                submitDraft()
              }}
            >
              <textarea
                aria-label="继续向节点执行者提问"
                placeholder={`继续和 ${d.title || d.role || 'Agent'} 对话（追问细节、排查失败或交代下一步）… (⌘+Enter 发送)`}
                rows={2}
                maxLength={8000}
                disabled={!followupEnabled}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    submitDraft()
                  }
                }}
              />
              <div className="ns-composer-bar">
                <Segmented<NodeFollowupMode>
                  size="sm"
                  ariaLabel="续聊权限模式"
                  value={followupMode}
                  onChange={setFollowupMode}
                  options={[
                    { value: 'readonly', label: '只读追问', icon: Eye },
                    { value: 'workspace', label: '操作工作区', icon: Wrench },
                  ]}
                />
                {thread.nativeResume && (
                  <button
                    type="button"
                    className={`btn btn-xs${freshSession ? ' btn-primary' : ' btn-ghost'}`}
                    title={freshSession ? '当前新开上下文，点击切回续接原会话' : '点击切为基于节点历史新开会话'}
                    onClick={() => setFreshSession((v) => !v)}
                  >
                    {freshSession ? '新上下文' : '续原会话'}
                  </button>
                )}
                {activeTurn ? (
                  <button type="button" className="btn btn-sm ns-send ns-stop" disabled={stopping} onClick={() => void stopActive()}>
                    <Square size={12} />
                    停止
                  </button>
                ) : (
                  <button className="btn btn-primary btn-sm ns-send" disabled={!followupEnabled || !draft.trim()}>
                    <Send size={13} />
                    发送
                  </button>
                )}
              </div>
            </form>
          ) : (
            <p className="faint ns-readonly-hint" role="status">
              {thread?.followupReason ?? '当前没有可发送消息的会话；历史记录仍可回看。'}
            </p>
          )}
          {isViewer && <p className="faint ns-warn">当前身份只读，空间成员可与节点执行者继续对话。</p>}
          {error && <p className="ns-err" role="alert">{error}</p>}
        </div>
      </section>
    </div>
  )
}
