import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import {
  AlertCircle,
  ArrowDown,
  BookOpen,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  FileDiff,
  FilePen,
  FileText,
  GitFork,
  Globe,
  History,
  Image as ImageIcon,
  ImagePlus,
  Laptop,
  Layers,
  ListChecks,
  Maximize2,
  MessagesSquare,
  RotateCcw,
  ScrollText,
  Search,
  Send,
  Square,
  SquareTerminal,
  Terminal,
  Wrench,
  X,
  XCircle,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import type {
  GraphNode,
  NodeDetail,
  NodeFollowupImageMediaType,
  NodeFollowupMode,
  NodeFollowupTool,
  NodeFollowupTurn,
  NodeSessionInput,
  NodeSessionMode,
  NodeSessionThreadView,
  RunDelivery,
  RunSummary,
} from '@meshonal/core'
import { sessionReceipts } from '@meshonal/core/session-receipts'
import { useAsync, useSource } from '../../api'
import { ActionRow } from '../../components/action-row'
import { AgentMark, markOf } from '../../components/agent-mark'
import { AgentIcon } from '../../components/steward/talk-picker'
import { Dialog, EmptyState, ErrorState, Segmented, Skeleton, StatusDot, Switch, TypewriterGlint, toast } from '../../components/ui'
import { toolAction, type ActionKind } from '../../lib/actions'
import { harnessDisplayName } from '../../lib/harness-name'
import { fmtDuration, fmtTime, fmtTokens } from '../../lib/format'
import { Markdown } from '../../lib/markdown'
import { prefersReducedMotion, useLastDefined, usePresence } from '../../lib/motion'
import { Link, navigate, setQuery } from '../../lib/router'
import { labLink } from '../eval/lab-model'
import { SessionInspector } from './session-inspector'
import {
  buildSessionInspectorModel,
  parseSubagentCall,
  type InspectorTabId,
  type SessionInspectorModel,
  type SubagentCallItem,
} from './session-inspector-model'
import { SessionRichStep, SubagentInlineList } from './session-rich-step'
import { buildSessionViewModel, summarizeWork, type SessionItem, type SessionToolItem, type WorkStep } from './session-turns'
import './node-session.css'

const EMPTY_TURNS: NodeFollowupTurn[] = []
const MAX_UPLOAD_IMAGES = 4
const MAX_UPLOAD_BYTES = 6 * 1024 * 1024
const ACCEPTED_IMAGE_TYPES = new Set<NodeFollowupImageMediaType>(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

interface PendingFollowupImage {
  id: string
  name: string
  mediaType: NodeFollowupImageMediaType
  dataBase64: string
  previewUrl: string
  size: number
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

interface ParsedCheckItem {
  id?: string
  criterion: string
  pass?: boolean
  evidence?: string
}

/** 将纯长 JSON 结构化结果收拢为结构化摘要卡 + 可展开原文，避免原始大段 JSON 裸露在对话流中。 */
function AssistantReplyBody({ text }: { text: string }) {
  const [openRaw, setOpenRaw] = useState(false)
  const [copied, setCopied] = useState(false)

  const parsed = useMemo(() => {
    const trimmed = text.trim()
    if (!(trimmed.startsWith('{') && trimmed.endsWith('}')) && !(trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      return null
    }
    const rawLines = trimmed.split('\n')
    if (rawLines.length < 8 && trimmed.length < 360) return null
    try {
      const value = JSON.parse(trimmed) as unknown
      const pretty = JSON.stringify(value, null, 2)
      const prettyLines = pretty.split('\n')
      let checks: ParsedCheckItem[] | undefined
      let summary = Array.isArray(value) ? `${value.length} 条记录` : `${Object.keys((value as Record<string, unknown>) ?? {}).length} 个字段`
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>
        if (Array.isArray(obj.checks) && obj.checks.length > 0) {
          const mapped = obj.checks
            .map((entry): ParsedCheckItem | null => {
              if (!entry || typeof entry !== 'object') return null
              const rec = entry as Record<string, unknown>
              const criterion = typeof rec.criterion === 'string' ? rec.criterion : typeof rec.title === 'string' ? rec.title : typeof rec.name === 'string' ? rec.name : ''
              if (!criterion) return null
              return {
                id: typeof rec.id === 'string' ? rec.id : undefined,
                criterion,
                pass: typeof rec.pass === 'boolean' ? rec.pass : undefined,
                evidence: typeof rec.evidence === 'string' ? rec.evidence : undefined,
              }
            })
            .filter((x): x is ParsedCheckItem => x !== null)
          if (mapped.length > 0) {
            checks = mapped
            const passed = mapped.filter((c) => c.pass === true).length
            const failed = mapped.filter((c) => c.pass === false).length
            summary = failed > 0 ? `${mapped.length} 项校验 · ${passed} 通过 · ${failed} 失败` : `${mapped.length} 项校验 · ${passed} 通过`
          }
        }
      }
      return { pretty, lineCount: prettyLines.length, checks, summary }
    } catch {
      return null
    }
  }, [text])

  if (!parsed) {
    return (
      <div className="ns-md">
        <Markdown source={text} breaks />
      </div>
    )
  }

  async function copyJson() {
    try {
      await navigator.clipboard.writeText(parsed!.pretty)
      setCopied(true)
      toast('已复制结构化 JSON', { tone: 'success', duration: 1600 })
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }

  return (
    <div className="ns-json-card">
      <div className="ns-json-head">
        <Code2 size={13} aria-hidden />
        <span className="ns-json-title">结构化输出</span>
        <span className="ns-json-summary num">{parsed.summary}</span>
        <span className="faint mono num">{parsed.lineCount} 行</span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="btn btn-xs btn-ghost"
          onClick={() => void copyJson()}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          复制
        </button>
        <button
          type="button"
          className="btn btn-xs btn-ghost"
          aria-expanded={openRaw}
          onClick={() => setOpenRaw((v) => !v)}
        >
          <ChevronRight className={`ns-json-chev${openRaw ? ' is-open' : ''}`} size={12} aria-hidden />
          {openRaw ? '收起 JSON' : '查看 JSON'}
        </button>
      </div>

      {parsed.checks && (
        <div className="expand" data-open={!openRaw}>
          <div inert={openRaw || undefined}>
            <ul className="ns-check-list" aria-label="结构化校验摘要">
              {parsed.checks.slice(0, 6).map((c, idx) => (
                <li key={c.id ?? idx} className="ns-check-item" data-pass={c.pass === true ? 'ok' : c.pass === false ? 'fail' : 'neutral'}>
                  <span className="ns-check-icon" aria-hidden>
                    {c.pass === true ? <CheckCircle2 size={13} /> : c.pass === false ? <XCircle size={13} /> : <AlertCircle size={13} />}
                  </span>
                  <div className="ns-check-body">
                    <div className="ns-check-title">
                      {c.id && <span className="ns-check-id mono">{c.id}</span>}
                      <span>{c.criterion}</span>
                    </div>
                    {c.evidence && (
                      <div className="ns-check-evidence">
                        <Markdown source={c.evidence} />
                      </div>
                    )}
                  </div>
                </li>
              ))}
              {parsed.checks.length > 6 && (
                <li className="ns-check-more">
                  <button type="button" className="btn btn-xs btn-ghost" onClick={() => setOpenRaw(true)}>
                    还有 {parsed.checks.length - 6} 项，点击查看完整 JSON
                  </button>
                </li>
              )}
            </ul>
          </div>
        </div>
      )}

      {!parsed.checks && (
        <div className="expand" data-open={!openRaw}>
          <div inert={openRaw || undefined}>
            <pre className="ns-json-preview mono">{parsed.pretty.split('\n').slice(0, 6).join('\n')}\n…</pre>
          </div>
        </div>
      )}

      <div className="expand" data-open={openRaw}>
        <div inert={!openRaw || undefined}>
          <pre className="ns-json-pre mono">{parsed.pretty}</pre>
        </div>
      </div>
    </div>
  )
}

const WORK_KIND_ICON: Record<ActionKind | 'thought', LucideIcon> = {
  thought: Brain,
  read: FileText,
  search: Search,
  edit: FilePen,
  command: SquareTerminal,
  web: Globe,
  knowledge: BookOpen,
  delegate: Send,
  other: Wrench,
}

function ThoughtStepRow({ text, seq, nodeId }: { text: string; seq?: number; nodeId?: string }) {
  const [open, setOpen] = useState(false)
  const preview = text.replace(/\s+/g, ' ').trim() || '思考过程'
  return (
    <li className="act-row ns-thought-item">
      <div className="ns-step-row">
        <button
          type="button"
          className="act-head pressable"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="act-icon" aria-hidden>
            <Brain />
          </span>
          <span className="act-live">
            <span className="ns-thought-preview truncate">{preview}</span>
          </span>
          <ChevronRight className="act-chev" aria-hidden />
        </button>
        {seq !== undefined && nodeId && (
          <button
            type="button"
            className="btn btn-xs btn-ghost mono ns-seq-chip"
            title="在 Trace 中定位"
            onClick={() => setQuery({ view: 'trace', node: nodeId, seq: String(seq) })}
          >
            #{seq}
          </button>
        )}
      </div>
      <div className="expand" data-open={open}>
        <div inert={!open || undefined}>
          <div className="ns-thought-body">{text}</div>
        </div>
      </div>
    </li>
  )
}

function PromptPill({ title, ts, seq, text }: { title: string; ts: string; seq: number; text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="ns-prompt-pill">
      <button
        type="button"
        className="ns-prompt-head pressable"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <FileText size={13} aria-hidden />
        <span>{title}</span>
        <span className="mono faint">{fmtTime(ts)} · #{seq}</span>
        <ChevronRight className="ns-prompt-chev" aria-hidden />
      </button>
      <div className="expand" data-open={open}>
        <div inert={!open || undefined}>
          <pre className="ns-pre">{text}</pre>
        </div>
      </div>
    </div>
  )
}

function WorkActivityGroup({
  item,
  nodeId,
  defaultOpen = false,
  onOpenInspector,
  onOpenSubagent,
}: {
  item: Extract<SessionItem, { kind: 'work' }>
  nodeId: string
  defaultOpen?: boolean
  onOpenInspector?: (tab: InspectorTabId, highlightId?: string) => void
  onOpenSubagent?: (sub: SubagentCallItem) => void
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [openTool, setOpenTool] = useState<string | undefined>()
  const wasRunning = useRef(item.running)
  const [settled, setSettled] = useState(false)

  useEffect(() => {
    if (wasRunning.current && !item.running) setSettled(true)
    wasRunning.current = item.running
  }, [item.running])

  const subagentCalls = useMemo(() => {
    const out: SubagentCallItem[] = []
    for (const step of item.steps) {
      if (step.kind !== 'tool') continue
      const sub = parseSubagentCall(step.tool.tool, step.tool.input, step.tool.output, {
        id: step.tool.id,
        ok: step.tool.ok,
        running: step.tool.running,
        ms: step.tool.ms,
        ts: step.tool.ts,
      })
      if (sub) out.push(sub)
    }
    return out
  }, [item.steps])

  // 折叠态露出全部子 Agent 快捷行；展开态仅保留仍在运行的子 Agent（避免与已展开步骤重复）
  const surfacedSubagents = useMemo(
    () => (open ? subagentCalls.filter((s) => s.status === 'running') : subagentCalls),
    [open, subagentCalls],
  )

  // 折叠态下仅露出当前 1 条活跃或失败步骤，不刷屏
  const previewStep = useMemo(() => {
    if (open) return undefined
    const isSurfacedSub = (s: WorkStep) =>
      s.kind === 'tool' && surfacedSubagents.some((sub) => sub.id === s.tool.id)
    for (let i = item.steps.length - 1; i >= 0; i--) {
      const s = item.steps[i]!
      if (s.kind === 'tool' && s.tool.running && !isSurfacedSub(s)) return s
    }
    for (let i = item.steps.length - 1; i >= 0; i--) {
      const s = item.steps[i]!
      if (s.kind === 'tool' && s.tool.ok === false && !isSurfacedSub(s)) return s
    }
    if (item.running) {
      const last = item.steps.at(-1)
      if (last && !isSurfacedSub(last)) return last
    }
    return undefined
  }, [open, item.steps, item.running, surfacedSubagents])

  const PrimaryIcon = WORK_KIND_ICON[item.primaryKind ?? 'thought']
  const liveLabel = item.headline

  const renderStep = (step: WorkStep, idx: number) => {
    if (step.kind === 'thought') {
      return <ThoughtStepRow key={`th-${step.seq}-${idx}`} text={step.text} seq={step.seq} nodeId={nodeId} />
    }
    if (step.kind === 'plan') {
      return (
        <li key={`pl-${step.seq}-${idx}`} className="act-row ns-plan-item">
          <div className="ns-step-row ns-plan-head">
            <span className="act-icon" aria-hidden>
              <ListChecks />
            </span>
            <span className="ns-plan-title">{step.summary}</span>
            <button
              type="button"
              className="btn btn-xs btn-ghost mono ns-seq-chip"
              title="在 Trace 中定位"
              onClick={() => setQuery({ view: 'trace', node: nodeId, seq: String(step.seq) })}
            >
              #{step.seq}
            </button>
          </div>
          {step.items?.length ? (
            <ul className="ns-plan-list">
              {step.items.map((p, i) => (
                <li key={i} data-st={p.status}>
                  <span className="ns-plan-dot" aria-hidden />
                  <span className="ns-plan-item-text">{p.title}</span>
                  {p.status ? <span className="ns-plan-st mono faint">{p.status}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      )
    }
    if (step.kind === 'system') {
      return (
        <li key={`sy-${step.seq}-${idx}`} className="act-row ns-sys-item">
          <div className="ns-step-row ns-sys-inline">
            <span className="truncate">{step.text}</span>
            <button
              type="button"
              className="btn btn-xs btn-ghost mono ns-seq-chip"
              title="在 Trace 中定位"
              onClick={() => setQuery({ view: 'trace', node: nodeId, seq: String(step.seq) })}
            >
              #{step.seq}
            </button>
          </div>
        </li>
      )
    }
    const t: SessionToolItem = step.tool
    const action = toolAction(t.tool, t.input, t.output, t.ok)
    const state = t.running ? 'running' : t.ok === false ? 'failed' : t.ok === true ? 'done' : 'stopped'
    return (
      <ActionRow
        key={t.id}
        action={action}
        state={state}
        ms={t.ms}
        animate={t.running}
        open={openTool === t.id}
        onToggle={() => setOpenTool((cur) => (cur === t.id ? undefined : t.id))}
      >
        <SessionRichStep
          id={t.id}
          tool={t.tool}
          input={t.input}
          output={t.output}
          ok={t.ok}
          running={t.running}
          ms={t.ms}
          ts={t.ts}
          onOpenInspector={onOpenInspector}
          onOpenSubagent={onOpenSubagent}
        />
      </ActionRow>
    )
  }

  return (
    <div className={`ns-work${item.running ? ' is-live' : ''}${item.failedCount > 0 ? ' has-fail' : ''}`}>
      <button
        type="button"
        className="ns-work-head pressable"
        aria-expanded={open}
        title={item.summary}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ns-work-icon" aria-hidden>
          <PrimaryIcon />
        </span>
        {item.running ? (
          <span className="ns-work-live">
            <TypewriterGlint text={liveLabel} />
          </span>
        ) : (
          <span className={`ns-work-label truncate${settled ? ' codex-reveal-once' : ''}`}>
            {item.headline}
          </span>
        )}
        {!item.running && item.failedCount > 0 && (
          <span className="ns-work-fail num">{item.failedCount} 处失败</span>
        )}
        <span className="ns-work-count mono num">{item.steps.length} 步</span>
        <ChevronRight className="ns-work-chev" aria-hidden />
      </button>

      <div className="expand ns-work-expand" data-open={open}>
        <div inert={!open || undefined}>
          <div className="ns-work-tree">
            <ul className="act-list ns-work-list" aria-label="执行步骤">
              {item.steps.map(renderStep)}
            </ul>
          </div>
        </div>
      </div>

      {surfacedSubagents.length > 0 && (
        <SubagentInlineList
          items={surfacedSubagents}
          onOpenInspector={onOpenInspector}
          onOpenSubagent={onOpenSubagent}
        />
      )}

      {!open && previewStep && (
        <div className="ns-work-tree ns-work-preview">
          <ul className="act-list ns-work-list" aria-label="当前步骤">
            {renderStep(previewStep, 0)}
          </ul>
        </div>
      )}
    </div>
  )
}

function FollowupToolList({
  turnId,
  ts,
  tools,
  live,
  nodeId,
  onOpenInspector,
  onOpenSubagent,
}: {
  turnId: string
  ts: string
  tools: NodeFollowupTool[]
  live: boolean
  nodeId: string
  onOpenInspector?: (tab: InspectorTabId, highlightId?: string) => void
  onOpenSubagent?: (sub: SubagentCallItem) => void
}) {
  const [openTool, setOpenTool] = useState<string | undefined>()
  const workItem = useMemo<Extract<SessionItem, { kind: 'work' }> | null>(() => {
    if (tools.length <= 1) return null
    const steps: WorkStep[] = tools.map((t, idx) => ({
      kind: 'tool',
      tool: {
        id: `fu-${turnId}-${t.id}`,
        tool: t.tool,
        input: t.input,
        output: t.output,
        ok: t.ok,
        ms: t.ms,
        seqStart: idx + 1,
        ts,
        running: t.ok === undefined && live,
      },
    }))
    // 续聊中由底部 LiveElapsed 负责文本生成态，工具组只在存在活跃工具时扫光
    const meta = summarizeWork(steps, false)
    return { kind: 'work', id: `fu-${turnId}-${tools[0]!.id}`, steps, ...meta }
  }, [turnId, ts, tools, live])

  if (!tools.length) return null
  if (workItem) {
    return (
      <WorkActivityGroup
        item={workItem}
        nodeId={nodeId}
        onOpenInspector={onOpenInspector}
        onOpenSubagent={onOpenSubagent}
      />
    )
  }

  const t = tools[0]!
  const toolId = `fu-${turnId}-${t.id}`
  const action = toolAction(t.tool, t.input, t.output, t.ok)
  const state = t.ok === undefined ? (live ? 'running' : 'stopped') : t.ok ? 'done' : 'failed'
  const singleSub = parseSubagentCall(t.tool, t.input, t.output, {
    id: toolId,
    ok: t.ok,
    running: state === 'running',
    ms: t.ms,
    ts,
  })
  return (
    <div className="ns-tools-wrap">
      <ul className="act-list ns-tools" aria-label="本轮工具调用">
        <ActionRow
          key={toolId}
          action={action}
          state={state}
          ms={t.ms}
          animate={live}
          open={openTool === toolId}
          onToggle={() => setOpenTool((v) => (v === toolId ? undefined : toolId))}
        >
          <SessionRichStep
            id={toolId}
            tool={t.tool}
            input={t.input}
            output={t.output}
            ok={t.ok}
            running={state === 'running'}
            ms={t.ms}
            ts={ts}
            onOpenInspector={onOpenInspector}
            onOpenSubagent={onOpenSubagent}
          />
        </ActionRow>
      </ul>
      {singleSub && openTool !== toolId && (
        <SubagentInlineList
          items={[singleSub]}
          onOpenInspector={onOpenInspector}
          onOpenSubagent={onOpenSubagent}
        />
      )}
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
      <TypewriterGlint text={label} />
      <span className="ns-live-elapsed mono num">{fmtDuration(ms)}</span>
    </div>
  )
}

function shortId(id: string) {
  return id.length > 16 ? `${id.slice(0, 12)}…` : id
}

export function NodeSessionTab({
  d,
  runId,
  requirementId,
  fullPage,
  delivery,
  childRuns,
  siblingNodes,
  inspectorTab,
  onSelectInspectorTab,
  onInspectorModel,
}: {
  d: NodeDetail
  runId: string
  requirementId?: string
  fullPage?: boolean
  delivery?: RunDelivery | null
  childRuns?: RunSummary[]
  siblingNodes?: GraphNode[]
  inspectorTab?: InspectorTabId | null
  onSelectInspectorTab?: (tab: InspectorTabId | null, highlightId?: string) => void
  onInspectorModel?: (model: SessionInspectorModel) => void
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
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [localInspectorTab, setLocalInspectorTab] = useState<InspectorTabId | null>(null)
  const [localHighlight, setLocalHighlight] = useState<{ id?: string; nonce: number }>({ nonce: 0 })
  const [pendingImages, setPendingImages] = useState<PendingFollowupImage[]>([])
  const [removingImageIds, setRemovingImageIds] = useState<Set<string>>(() => new Set())
  const [dragOver, setDragOver] = useState(false)
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const feedEnd = useRef<HTMLDivElement>(null)
  const removeTimersRef = useRef<number[]>([])
  const scrollBtn = usePresence(showScrollBottom, 140)
  const localInspectorOpen = Boolean(!onSelectInspectorTab && localInspectorTab)
  const localSheet = usePresence(localInspectorOpen, 180)
  const shownLocalTab = useLastDefined(localInspectorTab)

  const removePendingImage = useCallback((id: string) => {
    if (prefersReducedMotion()) {
      setPendingImages((prev) => prev.filter((item) => item.id !== id))
      return
    }
    setRemovingImageIds((prev) => new Set(prev).add(id))
    const timer = window.setTimeout(() => {
      setPendingImages((prev) => prev.filter((item) => item.id !== id))
      setRemovingImageIds((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }, 160)
    removeTimersRef.current.push(timer)
  }, [])

  useEffect(() => {
    return () => {
      for (const t of removeTimersRef.current) window.clearTimeout(t)
      removeTimersRef.current = []
    }
  }, [])

  const syncScrollBottom = useCallback(() => {
    const el = feedRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    setShowScrollBottom(dist > 160)
    setScrolledUp(dist > 18)
  }, [])

  const scrollToBottom = useCallback(() => {
    const el = feedRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [])

  useEffect(() => {
    setStreamed(null)
    setError('')
    setDraft('')
    setBound('')
    setFreshSession(false)
    setSelectedAttempt(null)
    setShowScrollBottom(false)
    setScrolledUp(false)
    setLocalInspectorTab(null)
    setPendingImages([])
    setRemovingImageIds(new Set())
    setDragOver(false)
    setLightboxImage(null)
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
  const turns = thread?.turns ?? EMPTY_TURNS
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

  const inspectorModel = useMemo(
    () =>
      buildSessionInspectorModel({
        runId,
        nodeId,
        detail: d,
        attempts: vm.attempts,
        turns,
        delivery,
        childRuns,
        siblingNodes,
        cwd: thread?.cwd,
        resumeCommand: thread?.resumeCommand,
        followupImageHref: (turnId, imageId) => ds.nodeFollowupImageHref(runId, nodeId, turnId, imageId),
      }),
    [ds, runId, nodeId, d, vm.attempts, turns, delivery, childRuns, siblingNodes, thread?.cwd, thread?.resumeCommand],
  )

  useEffect(() => {
    onInspectorModel?.(inspectorModel)
  }, [inspectorModel, onInspectorModel])

  const activeInspectorTab = onSelectInspectorTab ? (inspectorTab ?? null) : localInspectorTab

  const openInspector = useCallback(
    (tab: InspectorTabId, highlightId?: string) => {
      if (onSelectInspectorTab) {
        onSelectInspectorTab(tab, highlightId)
        return
      }
      setLocalInspectorTab(tab)
      if (highlightId) setLocalHighlight((prev) => ({ id: highlightId, nonce: prev.nonce + 1 }))
    },
    [onSelectInspectorTab],
  )

  const toggleInspectorTab = useCallback(
    (tab: InspectorTabId) => {
      const next = activeInspectorTab === tab ? null : tab
      if (onSelectInspectorTab) {
        onSelectInspectorTab(next)
        return
      }
      setLocalInspectorTab(next)
    },
    [activeInspectorTab, onSelectInspectorTab],
  )

  const openSubagent = useCallback(
    (sub: SubagentCallItem) => {
      if (sub.targetRunId && sub.targetRunId !== runId) {
        const q = sub.targetNodeId ? `?view=sessions&node=${encodeURIComponent(sub.targetNodeId)}` : '?view=sessions'
        navigate(`/run/${encodeURIComponent(sub.targetRunId)}${q}`)
        return
      }
      if (sub.targetNodeId) {
        setQuery({ view: 'sessions', node: sub.targetNodeId, dtab: undefined })
        return
      }
      if (sub.targetRunId) {
        setQuery({ view: 'sessions', dtab: undefined })
      }
    },
    [runId],
  )

  const lastTurn = turns.at(-1)
  useEffect(() => {
    if (lastTurn) {
      feedEnd.current?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'end' })
    }
  }, [lastTurn?.id, lastTurn?.status, lastTurn?.tools.length])

  useEffect(() => {
    const id = requestAnimationFrame(syncScrollBottom)
    return () => cancelAnimationFrame(id)
  }, [shownAttempt?.attempt, shownAttempt?.items.length, turns.length, syncScrollBottom])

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

  async function addImageFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList)
    if (!files.length) return
    const remaining = MAX_UPLOAD_IMAGES - pendingImages.length
    if (remaining <= 0) {
      toast(`单次最多附带 ${MAX_UPLOAD_IMAGES} 张图片`, { tone: 'failed' })
      return
    }
    const added: PendingFollowupImage[] = []
    for (const file of files) {
      if (added.length >= remaining) {
        toast(`单次最多附带 ${MAX_UPLOAD_IMAGES} 张图片`, { tone: 'failed' })
        break
      }
      const mediaType = (file.type === 'image/jpg' ? 'image/jpeg' : file.type) as NodeFollowupImageMediaType
      if (!ACCEPTED_IMAGE_TYPES.has(mediaType)) {
        toast(`不支持的图片格式：${file.name || file.type || '未知'}（仅支持 PNG/JPEG/WebP/GIF）`, { tone: 'failed' })
        continue
      }
      if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
        toast(`图片 ${file.name || ''} 超过 6 MB 限制`, { tone: 'failed' })
        continue
      }
      try {
        const dataUrl = await readFileAsDataUrl(file)
        const comma = dataUrl.indexOf(',')
        if (comma === -1) continue
        added.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: file.name || `screenshot-${pendingImages.length + added.length + 1}.${mediaType.split('/')[1]}`,
          mediaType,
          dataBase64: dataUrl.slice(comma + 1),
          previewUrl: dataUrl,
          size: file.size,
        })
      } catch {
        toast(`读取图片失败：${file.name || ''}`, { tone: 'failed' })
      }
    }
    if (added.length) setPendingImages((prev) => [...prev, ...added].slice(0, MAX_UPLOAD_IMAGES))
  }

  function handleFollowupPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const imageFiles: File[] = []
    for (const item of Array.from(e.clipboardData.items ?? [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile()
        if (f) imageFiles.push(f)
      }
    }
    if (imageFiles.length) {
      e.preventDefault()
      void addImageFiles(imageFiles)
    }
  }

  function handleComposerDrop(e: DragEvent<HTMLFormElement>) {
    e.preventDefault()
    setDragOver(false)
    if (!followupEnabled) return
    const files = Array.from(e.dataTransfer.files ?? []).filter((f) => f.type.startsWith('image/'))
    if (files.length) void addImageFiles(files)
  }

  async function sendFollowup(text: string, forceFresh = false, overrideImages?: PendingFollowupImage[]) {
    const clean = text.trim()
    const imgs = overrideImages ?? pendingImages
    if ((!clean && imgs.length === 0) || busy || activeTurn) return
    setBusy(true)
    setError('')
    try {
      const { turn } = await ds.postNodeFollowup(runId, nodeId, {
        text: clean,
        mode: followupMode,
        freshSession: forceFresh || freshSession,
        ...(imgs.length
          ? { images: imgs.map(({ name, mediaType, dataBase64 }) => ({ name, mediaType, dataBase64 })) }
          : {}),
      })
      setDraft('')
      if (!overrideImages) setPendingImages([])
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

  const inspectorPills = useMemo(() => {
    const items: Array<{
      id: InspectorTabId
      label: string
      icon: LucideIcon
      count?: number
      alert?: boolean
      live?: boolean
      title: string
    }> = []
    if (changedFilesCount > 0) {
      items.push({ id: 'code', label: '代码', icon: FileDiff, count: changedFilesCount, title: '查看该节点改动的文件 Diff' })
    }
    if (inspectorModel.commands.length > 0 || fullPage) {
      items.push({
        id: 'terminal',
        label: '终端',
        icon: SquareTerminal,
        count: inspectorModel.commands.length || undefined,
        alert: inspectorModel.failedCommands > 0,
        title: inspectorModel.failedCommands > 0
          ? `查看终端命令（${inspectorModel.failedCommands} 条失败）或打开交互终端`
          : '查看命令记录或打开交互式 Web 终端',
      })
    }
    if (inspectorModel.browserTargets.length > 0 || fullPage) {
      items.push({
        id: 'browser',
        label: '浏览器',
        icon: Globe,
        count: inspectorModel.browserTargets.length || undefined,
        title: '打开内嵌浏览器预览',
      })
    }
    if (inspectorModel.media.length > 0) {
      items.push({
        id: 'media',
        label: '图片',
        icon: ImageIcon,
        count: inspectorModel.media.length,
        title: '查看图片产物与截图画廊',
      })
    }
    if (inspectorModel.subagents.length > 0) {
      items.push({
        id: 'subagents',
        label: '子 Agent',
        icon: GitFork,
        count: inspectorModel.subagents.length,
        live: inspectorModel.runningSubagents > 0,
        title: '查看子 Agent 委派与子流程',
      })
    }
    return items
  }, [changedFilesCount, inspectorModel, fullPage])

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
    if (liveTurn) {
      if (!clean) return
      if (liveEnabled && !moved) void sendLive({ text: clean, waitForReply: wait, mode: effectiveSteerMode })
      return
    }
    if (!clean && pendingImages.length === 0) return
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
              className="ns-ref-btn pressable mono"
              title={`点击复制会话 ID：${harnessDisplayName(ref.harness)} (${ref.harness}) · ${ref.sessionId}${ref.deviceId ? ` · @${ref.deviceId}` : ''}`}
              onClick={() => void copyText('sid', ref.sessionId, '已复制会话 ID')}
            >
              <AgentIcon harness={ref.harness} size={13} />
              <span className="ns-ref-harness">{harnessDisplayName(ref.harness)}</span>
              <span className="ns-ref-id">
                <span className="faint">·</span>
                <span>{shortId(ref.sessionId)}</span>
              </span>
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
          {/* 右侧工作台检视面板已展开时，标签已由右栏承载，顶栏不再重复铺一排按钮 */}
          {inspectorPills.length > 0 && !(onSelectInspectorTab && activeInspectorTab) && (
            <div className="ns-inspector-pills" role="group" aria-label="工作台检视面板开关">
              {inspectorPills.map((pill) => {
                const PillIcon = pill.icon
                const active = activeInspectorTab === pill.id
                return (
                  <button
                    key={pill.id}
                    type="button"
                    className={`ns-insp-pill pressable${active ? ' is-active' : ''}${pill.alert ? ' has-alert' : ''}`}
                    aria-pressed={active}
                    title={pill.title}
                    onClick={() => toggleInspectorTab(pill.id)}
                  >
                    {pill.live ? <StatusDot tone="running" pulse /> : <PillIcon size={13} aria-hidden />}
                    <span>{pill.label}</span>
                    {pill.count !== undefined && pill.count > 0 && (
                      <span className="ns-insp-count mono num">{pill.count}</span>
                    )}
                  </button>
                )
              })}
            </div>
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
                  className={`ns-att-pill pressable mono num${on ? ' is-on' : ''}${a.status === 'failed' ? ' is-fail' : ''}`}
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

      <div className="ns-body">
        <div ref={feedRef} className="ns-feed" aria-label="节点会话记录" onScroll={syncScrollBottom}>
          <div className="ns-thread-inner">
            {threadQuery.error && !thread && <ErrorState error={threadQuery.error} onRetry={threadQuery.reload} />}
            {!thread && !threadQuery.error && (
              <div className="ns-skeleton">
                <Skeleton w="40%" h={14} />
                <Skeleton w="82%" h={42} />
              </div>
            )}

            {(!shownAttempt || shownAttempt.items.length === 0) && turns.length === 0 && thread && (
              d.state.error || d.state.status === 'blocked' || d.state.status === 'failed' ? (
                <div className="ns-diag-card" role="alert" data-status={d.state.status}>
                  <div className="ns-diag-head">
                    <AlertCircle size={16} aria-hidden />
                    <b>{d.state.status === 'blocked' ? '该节点在启动或执行阶段被阻塞' : '该节点执行失败且未产生会话记录'}</b>
                  </div>
                  {d.state.error && <pre className="ns-diag-err mono">{d.state.error}</pre>}
                  <p className="ns-diag-hint">
                    {thread.canFollowup
                      ? '可查看 Trace 排查前置环境/目录配置，或在下方直接向执行者追问排障建议。'
                      : '请先在 Trace 或画布中排查前置失败原因后再重试该节点。'}
                  </p>
                  <div className="ns-diag-actions">
                    {d.state.error && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => void copyText('diag-err', d.state.error!, '已复制错误信息')}
                      >
                        {copiedId === 'diag-err' ? <Check size={12} /> : <Copy size={12} />}
                        复制错误详情
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      onClick={() => setQuery({ view: 'trace', node: nodeId, dtab: undefined })}
                    >
                      <ScrollText size={12} />
                      查看 Trace
                    </button>
                  </div>
                </div>
              ) : (
                <EmptyState
                  compact
                  icon={MessagesSquare}
                  title="暂无会话记录"
                  body={thread.canFollowup ? '直接在下方发消息，即可与该节点执行者对话。' : '执行器上报思考、工具操作或回复后，会按回合出现在这里。'}
                />
              )
            )}

            {shownAttempt && shownAttempt.items.length > 0 && (
              <div className="ns-stream">
                {shownAttempt.items.map((item) => {
                  if (item.kind === 'prompt') {
                    const title = item.text.match(/^节点纠偏 #\d+/)?.[0] ?? '任务指令 Prompt'
                    return <PromptPill key={`p-${item.seq}`} title={title} ts={item.ts} seq={item.seq} text={item.text} />
                  }

                  if (item.kind === 'human') {
                    const pendingDelivery = liveTurn?.queuedSeq === item.seq
                    const receipt = receipts.get(item.seq)?.label ?? (pendingDelivery ? (liveTurn.queuedMode === 'steer' ? '正在打断当前回合' : '等待投递') : '尚无执行器回执')
                    return (
                      <div key={`h-${item.seq}`} className="ns-user-turn">
                        <div className="ns-user-bubble">{item.text}</div>
                        <div className={`ns-user-meta${pendingDelivery ? ' is-pending' : ''}`}>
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
                    return (
                      <WorkActivityGroup
                        key={item.id}
                        item={item}
                        nodeId={nodeId}
                        onOpenInspector={openInspector}
                        onOpenSubagent={openSubagent}
                      />
                    )
                  }

                  const isCopied = copiedId === `r-${item.seq}`
                  return (
                    <article key={`r-${item.seq}`} className="ns-assistant-turn">
                      <AssistantReplyBody text={item.text} />
                      <div className={`ns-assistant-foot${isCopied ? ' is-copied' : ''}`}>
                        <span className="mono faint">{fmtTime(item.ts)}</span>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          title="复制回复"
                          onClick={() => void copyText(`r-${item.seq}`, item.text, '已复制回复')}
                        >
                          {isCopied ? <Check size={12} /> : <Copy size={12} />}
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
                        {turn.images && turn.images.length > 0 && (
                          <div className="ns-turn-images" aria-label="本条消息附带的图片">
                            {turn.images.map((img) => {
                              const href = ds.nodeFollowupImageHref(runId, nodeId, turn.id, img.id)
                              if (!href) return null
                              return (
                                <button
                                  key={img.id}
                                  type="button"
                                  className="ns-turn-img-btn pressable"
                                  title={`${img.name}（点击查看大图）`}
                                  onClick={() => setLightboxImage({ url: href, name: img.name })}
                                >
                                  <img src={href} alt={img.name} loading="lazy" />
                                </button>
                              )
                            })}
                          </div>
                        )}
                        <div className="ns-user-bubble">{turn.userText}</div>
                        <div className="ns-user-meta">
                          <span>{turn.actor.id}</span>
                          <span>{turn.mode === 'readonly' ? '只读' : '工作区'}</span>
                          <span>{turn.resumed ? '续接原会话' : '上下文续聊'}</span>
                          {turn.images && turn.images.length > 0 && <span>{turn.images.length} 张图</span>}
                          <span className="mono">{fmtTime(turn.createdAt)}</span>
                        </div>
                      </div>

                      <article className="ns-assistant-turn">
                        {turn.thinking && (
                          <ul className="act-list ns-tools" aria-label="本轮思考过程">
                            <ThoughtStepRow text={turn.thinking} />
                          </ul>
                        )}

                        <FollowupToolList
                          turnId={turn.id}
                          ts={turn.createdAt}
                          tools={turn.tools}
                          live={live}
                          nodeId={nodeId}
                          onOpenInspector={openInspector}
                          onOpenSubagent={openSubagent}
                        />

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
                              <button type="button" className="btn btn-xs" onClick={() => void sendFollowup(turn.userText, true, [])}>
                                <RotateCcw size={12} />
                                改用节点上下文重发
                              </button>
                            )}
                          </div>
                        )}

                        {!live && (
                          <div className={`ns-assistant-foot${copiedId === turn.id ? ' is-copied' : ''}`}>
                            <span className="mono faint">
                              {turn.harness}
                              {turn.model ? ` · ${turn.model}` : ''}
                              {turn.deviceId ? ` · @${turn.deviceId}` : ''}
                              {tokens !== undefined ? ` · ${fmtTokens(tokens)} tok` : ''}
                            </span>
                            <Link className="btn btn-xs btn-ghost" to={labLink({ kind: 'node', runId, nodeId }, turn.id)}>回放实验</Link>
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
        {scrollBtn.mounted && !localInspectorOpen && (
          <button
            type="button"
            className="ns-scroll-bottom pressable"
            data-state={scrollBtn.state}
            aria-label="回到底部"
            title="回到底部"
            onClick={scrollToBottom}
          >
            <ArrowDown size={15} aria-hidden />
          </button>
        )}
        {localSheet.mounted && shownLocalTab && (
          <div className="ns-inspector-sheet" data-state={localSheet.state}>
            <SessionInspector
              runId={runId}
              requirementId={requirementId}
              nodeId={nodeId}
              nodeTitle={d.title || d.role || 'Agent'}
              detail={d}
              model={inspectorModel}
              activeTab={shownLocalTab}
              highlightId={localHighlight.id}
              highlightNonce={localHighlight.nonce}
              onTabChange={(tab) => setLocalInspectorTab(tab)}
              onClose={() => setLocalInspectorTab(null)}
              onNavigateSubagent={openSubagent}
            />
          </div>
        )}
      </div>

      <section className="ns-composer-wrap" data-scrolled-up={scrolledUp || undefined} aria-label="发送节点对话">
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
              className={`ns-composer-card${dragOver ? ' is-drag-over' : ''}`}
              onDragOver={(e) => {
                if (!followupEnabled) return
                e.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleComposerDrop}
              onSubmit={(e) => {
                e.preventDefault()
                submitDraft()
              }}
            >
              {pendingImages.length > 0 && (
                <div className="ns-attach-strip" aria-label="待发送的图片附件">
                  {pendingImages.map((img) => (
                    <div
                      key={img.id}
                      className="ns-attach-chip"
                      data-removing={removingImageIds.has(img.id) || undefined}
                    >
                      <button
                        type="button"
                        className="ns-attach-preview pressable"
                        title={`预览：${img.name} (${fmtBytes(img.size)})`}
                        onClick={() => setLightboxImage({ url: img.previewUrl, name: img.name })}
                      >
                        <img src={img.previewUrl} alt={img.name} />
                      </button>
                      <div className="ns-attach-meta">
                        <span className="ns-attach-name truncate" title={img.name}>{img.name}</span>
                        <span className="ns-attach-size mono faint">{fmtBytes(img.size)}</span>
                      </div>
                      <button
                        type="button"
                        className="ns-attach-rm pressable"
                        aria-label={`移除图片 ${img.name}`}
                        title="移除图片"
                        onClick={() => removePendingImage(img.id)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <textarea
                aria-label="继续向节点执行者提问"
                placeholder={`继续和 ${d.title || d.role || 'Agent'} 对话（支持粘贴或拖拽截图）… (⌘+Enter 发送)`}
                rows={2}
                maxLength={8000}
                disabled={!followupEnabled}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onPaste={handleFollowupPaste}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    submitDraft()
                  }
                }}
              />
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                className="ns-file-input"
                tabIndex={-1}
                aria-hidden
                onChange={(e) => {
                  if (e.target.files) void addImageFiles(e.target.files)
                  e.target.value = ''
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
                <button
                  type="button"
                  className={`btn btn-xs btn-ghost ns-img-btn${pendingImages.length ? ' has-files' : ''}`}
                  disabled={!followupEnabled || pendingImages.length >= MAX_UPLOAD_IMAGES}
                  title="上传图片给 Agent（支持粘贴或拖拽，最多 4 张，单张 ≤ 6 MB）"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImagePlus size={13} />
                  <span>{pendingImages.length > 0 ? `图片 ${pendingImages.length}/${MAX_UPLOAD_IMAGES}` : '传图'}</span>
                </button>
                <div className="ns-composer-right">
                  {thread.nativeResume && (
                    <button
                      type="button"
                      className={`ns-session-toggle pressable${freshSession ? ' is-fresh' : ''}`}
                      title={freshSession ? '当前为新开上下文，点击切回续接原会话' : '当前将续接原会话，点击切为基于节点历史新开会话'}
                      onClick={() => setFreshSession((v) => !v)}
                    >
                      <span className="ns-session-dot" aria-hidden />
                      <span>{freshSession ? '新上下文' : '续原会话'}</span>
                    </button>
                  )}
                  {activeTurn ? (
                    <button type="button" className="btn btn-sm ns-stop" disabled={stopping} onClick={() => void stopActive()}>
                      <Square size={12} />
                      停止
                    </button>
                  ) : (
                    <button className="btn btn-primary btn-sm" disabled={!followupEnabled || (!draft.trim() && pendingImages.length === 0)}>
                      <Send size={13} />
                      发送
                    </button>
                  )}
                </div>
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

      <Dialog
        open={lightboxImage !== null}
        onClose={() => setLightboxImage(null)}
        size="lg"
        title={lightboxImage?.name ?? '图片预览'}
        footer={
          lightboxImage ? (
            <a className="btn btn-sm btn-primary" href={lightboxImage.url} download={lightboxImage.name}>
              <Download size={13} />
              下载图片
            </a>
          ) : undefined
        }
      >
        {lightboxImage && (
          <div className="ns-lightbox-stage">
            <img className="ns-lightbox-img" src={lightboxImage.url} alt={lightboxImage.name} />
          </div>
        )}
      </Dialog>
    </div>
  )
}
