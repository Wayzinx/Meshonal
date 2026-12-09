import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import {
  Check,
  Copy,
  CornerDownLeft,
  Folder,
  Play,
  RotateCw,
  Square,
  SquareTerminal,
  Terminal,
  Zap,
} from 'lucide-react'
import type { NodeTerminalView, TerminalMenuPrompt } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import type { NodeTerminalConnection } from '../../api/source-m5'
import { Skeleton, StatusDot, toast } from '../../components/ui'
import { useLastDefined, usePresence } from '../../lib/motion'
import { parseAnsiScreen } from './ansi'
import './interactive-terminal.css'

const MAX_CLIENT_SNAPSHOT = 64 * 1024

function appendBuffer(prev: string, chunk: string): string {
  const next = prev + chunk
  if (next.length <= MAX_CLIENT_SNAPSHOT) return next
  const cut = next.slice(-MAX_CLIENT_SNAPSHOT)
  const nl = cut.indexOf('\n')
  return nl >= 0 && nl < 4096 ? cut.slice(nl + 1) : cut
}

function keyEventToPty(e: KeyboardEvent<HTMLDivElement>): string | null {
  if (e.metaKey) return null
  if (e.ctrlKey && !e.altKey) {
    const k = e.key.toLowerCase()
    if (k === 'c') return '\x03'
    if (k === 'd') return '\x04'
    if (k === 'l') return '\x0c'
    if (k === 'z') return '\x1a'
    if (k === 'a') return '\x01'
    if (k === 'e') return '\x05'
    if (k === 'u') return '\x15'
    if (k === 'w') return '\x17'
    return null
  }
  if (e.altKey) return null
  switch (e.key) {
    case 'Enter': return '\r'
    case 'Backspace': return '\x7f'
    case 'Tab': return '\t'
    case 'Escape': return '\x1b'
    case 'ArrowUp': return '\x1b[A'
    case 'ArrowDown': return '\x1b[B'
    case 'ArrowRight': return '\x1b[C'
    case 'ArrowLeft': return '\x1b[D'
    case 'Home': return '\x1b[H'
    case 'End': return '\x1b[F'
    case 'Delete': return '\x1b[3~'
    default:
      return e.key.length === 1 ? e.key : null
  }
}

export interface InteractiveTerminalProps {
  runId: string
  nodeId: string
  cwd?: string
  resumeCommand?: string
  onRunningChange?: (running: boolean) => void
}

/** 节点交互式 Web Terminal（PTY + WebSocket/SSE 实时流 + CLI 交互确认菜单一键应答）。 */
export function InteractiveTerminal({
  runId,
  nodeId,
  cwd,
  resumeCommand,
  onRunningChange,
}: InteractiveTerminalProps) {
  const ds = useSource()
  const me = useAsync((d) => d.me().catch(() => null), [])
  const canWrite = Boolean(!me.data?.member || me.data.member.role !== 'viewer')

  const [terminal, setTerminal] = useState<NodeTerminalView | null>(null)
  const [buffer, setBuffer] = useState('')
  const [prompt, setPrompt] = useState<TerminalMenuPrompt | null>(null)
  const [transport, setTransport] = useState<'ws' | 'sse' | 'closed'>('closed')
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [err, setErr] = useState('')
  const [lineInput, setLineInput] = useState('')
  const [focused, setFocused] = useState(false)
  const [copiedCmd, setCopiedCmd] = useState(false)

  const connRef = useRef<NodeTerminalConnection | null>(null)
  const screenRef = useRef<HTMLDivElement>(null)
  const stickBottomRef = useRef(true)
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 90, rows: 24 })

  useEffect(() => {
    onRunningChange?.(Boolean(terminal?.running))
  }, [terminal?.running, onRunningChange])

  // 初始查询是否已有活跃 PTY（切换标签或节点回来自动无缝续接）
  useEffect(() => {
    let alive = true
    setLoading(true)
    setErr('')
    ds.nodeTerminal(runId, nodeId)
      .then((existing) => {
        if (!alive) return
        if (existing) {
          setTerminal(existing)
          setBuffer(existing.snapshot)
          setPrompt(existing.prompt ?? null)
        } else {
          setTerminal(null)
          setBuffer('')
          setPrompt(null)
        }
      })
      .catch(() => {
        if (alive) setTerminal(null)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [ds, runId, nodeId])

  // 建立 WebSocket（失败时自动降级 SSE）双向流
  const activePaneId = terminal?.paneId
  useEffect(() => {
    if (!activePaneId) {
      connRef.current?.close()
      connRef.current = null
      setTransport('closed')
      return
    }
    const conn = ds.connectNodeTerminal(
      runId,
      nodeId,
      activePaneId,
      (ev) => {
        if (ev.type === 'snapshot') {
          setTerminal(ev.terminal)
          setBuffer(ev.terminal.snapshot)
          setPrompt(ev.terminal.prompt ?? null)
        } else if (ev.type === 'output') {
          setBuffer((prev) => appendBuffer(prev, ev.data))
        } else if (ev.type === 'prompt') {
          setPrompt(ev.prompt)
        } else if (ev.type === 'exit') {
          setPrompt(null)
          setTerminal((prev) => (prev ? { ...prev, running: false, exitCode: ev.exitCode } : prev))
        }
      },
      setTransport,
    )
    connRef.current = conn
    return () => {
      conn.close()
      if (connRef.current === conn) connRef.current = null
    }
  }, [ds, runId, nodeId, activePaneId])

  // 终端尺寸随右侧检视栏宽度/高度自适应同步到 PTY TIOCSWINSZ
  useEffect(() => {
    const el = screenRef.current
    if (!el || !terminal?.running || typeof ResizeObserver === 'undefined') return
    let timer: number | undefined
    const measure = () => {
      const cols = Math.max(36, Math.min(220, Math.floor((el.clientWidth - 20) / 7.4)))
      const rows = Math.max(10, Math.min(80, Math.floor((el.clientHeight - 16) / 18)))
      if (cols === lastSizeRef.current.cols && rows === lastSizeRef.current.rows) return
      lastSizeRef.current = { cols, rows }
      connRef.current?.resize(cols, rows)
      setTerminal((prev) => (prev ? { ...prev, cols, rows } : prev))
    }
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(measure, 120)
    })
    ro.observe(el)
    measure()
    return () => {
      window.clearTimeout(timer)
      ro.disconnect()
    }
  }, [terminal?.paneId, terminal?.running])

  const parsedLines = useMemo(() => parseAnsiScreen(buffer), [buffer])
  const promptVisible = Boolean(prompt && terminal?.running)
  const promptPresence = usePresence(promptVisible, 160)
  const shownPrompt = useLastDefined(prompt)

  useEffect(() => {
    const el = screenRef.current
    if (!el || !stickBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [parsedLines])

  const handleScreenScroll = useCallback(() => {
    const el = screenRef.current
    if (!el) return
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36
  }, [])

  async function launch(mode: 'shell' | 'resume', restart = false) {
    if (!canWrite || starting) return
    setStarting(true)
    setErr('')
    try {
      const started = await ds.startNodeTerminal(runId, nodeId, {
        mode,
        cols: lastSizeRef.current.cols,
        rows: lastSizeRef.current.rows,
        restart,
      })
      setTerminal(started)
      setBuffer(started.snapshot)
      setPrompt(started.prompt ?? null)
      stickBottomRef.current = true
      requestAnimationFrame(() => screenRef.current?.focus())
    } catch (e) {
      setErr(e instanceof Error ? e.message : '打开交互终端失败')
    } finally {
      setStarting(false)
    }
  }

  async function terminate() {
    if (!terminal) return
    connRef.current?.close()
    connRef.current = null
    try {
      await ds.closeNodeTerminal(runId, nodeId, terminal.paneId)
    } catch { /* 忽略已关闭终端 */ }
    setTerminal(null)
    setBuffer('')
    setPrompt(null)
    setTransport('closed')
  }

  function sendKey(data: string, promptChoice?: string) {
    if (!terminal?.running || !canWrite) return
    stickBottomRef.current = true
    if (connRef.current) connRef.current.sendInput(data, promptChoice)
    else void ds.writeNodeTerminal(runId, nodeId, { paneId: terminal.paneId, data, promptChoice }).catch(() => {})
    if (promptChoice) setPrompt(null)
  }

  function handleScreenKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!terminal?.running || !canWrite) return
    const seq = keyEventToPty(e)
    if (seq === null) return
    e.preventDefault()
    sendKey(seq)
  }

  function handleScreenPaste(e: ClipboardEvent<HTMLDivElement>) {
    if (!terminal?.running || !canWrite) return
    const pasted = e.clipboardData.getData('text')
    if (!pasted) return
    e.preventDefault()
    sendKey(pasted)
  }

  function submitLineInput() {
    if (!terminal?.running || !canWrite) return
    sendKey(`${lineInput}\r`)
    setLineInput('')
  }

  async function copyResume() {
    if (!resumeCommand) return
    try {
      await navigator.clipboard.writeText(resumeCommand)
      setCopiedCmd(true)
      toast('已复制本地接管命令', { tone: 'success', duration: 1800 })
      window.setTimeout(() => setCopiedCmd(false), 1600)
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }

  if (loading) {
    return (
      <div className="it-launch">
        <Skeleton w="48%" h={16} />
        <Skeleton w="84%" h={36} />
      </div>
    )
  }

  if (!terminal) {
    return (
      <div className="it-launch view-fade">
        <div className="it-launch-icon" aria-hidden>
          <SquareTerminal size={20} />
        </div>
        <div className="it-launch-title">交互式 Web 终端</div>
        <p className="it-launch-desc">
          在网页内直接连入节点工作目录的真实 PTY，支持直接按键交互、响应 CLI 确认菜单或接管原生 Agent 会话。
        </p>
        {cwd && (
          <div className="it-launch-cwd mono truncate" title={cwd}>
            <Folder size={12} aria-hidden />
            <span className="truncate">{cwd}</span>
          </div>
        )}
        <div className="it-launch-actions">
          <button
            type="button"
            className="btn btn-sm btn-primary pressable"
            disabled={!canWrite || starting}
            onClick={() => void launch('shell')}
          >
            <Play size={12} />
            {starting ? '启动中…' : '打开工作区终端'}
          </button>
          {resumeCommand && (
            <button
              type="button"
              className="btn btn-sm pressable"
              disabled={!canWrite || starting}
              title={`在网页终端直接执行：${resumeCommand}`}
              onClick={() => void launch('resume')}
            >
              <Terminal size={12} />
              接管原生会话
            </button>
          )}
        </div>
        {resumeCommand && (
          <div className="it-resume-copy">
            <code className="mono truncate" title={resumeCommand}>{resumeCommand}</code>
            <button
              type="button"
              className="btn btn-xs btn-ghost btn-icon"
              title="复制本地终端命令"
              aria-label="复制本地终端命令"
              onClick={() => void copyResume()}
            >
              {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
            </button>
          </div>
        )}
        {!canWrite && <p className="it-err faint">当前身份只读，空间成员可打开交互式终端。</p>}
        {err && <p className="it-err" role="alert">{err}</p>}
      </div>
    )
  }

  return (
    <div className="it-shell view-fade">
      <div className="it-bar">
        <div className="it-bar-left">
          <StatusDot tone={terminal.running ? 'running' : terminal.exitCode === 0 ? 'success' : 'failed'} pulse={terminal.running} />
          <span className="it-bar-mode">{terminal.mode === 'resume' ? '原生接管' : '工作区终端'}</span>
          <span className="it-bar-chip mono">
            {terminal.running
              ? transport === 'ws' ? 'WS' : transport === 'sse' ? 'SSE' : '连接中'
              : `退出 ${terminal.exitCode ?? '-'}`}
          </span>
          <span className="it-bar-dim mono num">{terminal.cols}×{terminal.rows}</span>
        </div>
        <div className="it-bar-right">
          <button
            type="button"
            className="btn btn-xs btn-ghost btn-icon"
            title="重启终端"
            aria-label="重启终端"
            disabled={!canWrite || starting}
            onClick={() => void launch(terminal.mode, true)}
          >
            <RotateCw size={12} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost btn-icon it-close-btn"
            title="结束并关闭终端"
            aria-label="结束并关闭终端"
            disabled={!canWrite}
            onClick={() => void terminate()}
          >
            <Square size={11} />
          </button>
        </div>
      </div>

      <div
        ref={screenRef}
        className={`it-screen mono${focused ? ' is-focused' : ''}`}
        tabIndex={0}
        role="application"
        aria-label="交互式终端屏幕，点击后可直接按键输入"
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onScroll={handleScreenScroll}
        onKeyDown={handleScreenKeyDown}
        onPaste={handleScreenPaste}
      >
        {parsedLines.map((line, lineIdx) => {
          const isLast = lineIdx === parsedLines.length - 1
          return (
            <div key={lineIdx} className="it-line">
              {line.segments.length === 0 ? (
                <span>{'\u00a0'}</span>
              ) : (
                line.segments.map((seg, segIdx) => {
                  const cls = [
                    seg.fg ? `it-fg-${seg.fg}` : '',
                    seg.bold ? 'it-bold' : '',
                    seg.dim ? 'it-dim' : '',
                    seg.underline ? 'it-ul' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                  return (
                    <span key={segIdx} className={cls || undefined}>
                      {seg.text}
                    </span>
                  )
                })
              )}
              {isLast && terminal.running && <span className="it-cursor" aria-hidden />}
            </div>
          )
        })}
      </div>

      {promptPresence.mounted && shownPrompt && (
        <div
          className="it-prompt-card"
          data-state={promptPresence.state}
          role="region"
          aria-label="终端交互确认提示"
        >
          <div className="it-prompt-head">
            <Zap size={12} aria-hidden />
            <span className="truncate">{shownPrompt.title}</span>
          </div>
          <div className="it-prompt-opts">
            {shownPrompt.options.map((opt) => (
              <button
                key={`${opt.label}-${opt.key}`}
                type="button"
                className="btn btn-xs btn-primary pressable"
                disabled={!canWrite || !terminal.running}
                onClick={() => sendKey(opt.key, opt.label)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="it-controls">
        <div className="it-keys" role="group" aria-label="快捷控制键">
          {[
            { label: 'Ctrl+C', seq: '\x03' },
            { label: 'Enter', seq: '\r' },
            { label: 'Tab', seq: '\t' },
            { label: '↑', seq: '\x1b[A' },
            { label: '↓', seq: '\x1b[B' },
            { label: 'y', seq: 'y\r' },
            { label: 'n', seq: 'n\r' },
          ].map((k) => (
            <button
              key={k.label}
              type="button"
              className="it-key mono pressable"
              disabled={!terminal.running || !canWrite}
              onClick={() => {
                sendKey(k.seq)
                screenRef.current?.focus()
              }}
            >
              {k.label}
            </button>
          ))}
        </div>

        <form
          className="it-cmd-form"
          onSubmit={(e) => {
            e.preventDefault()
            submitLineInput()
          }}
        >
          <span className="it-cmd-prefix mono" aria-hidden>$</span>
          <input
            type="text"
            className="it-cmd-input mono"
            value={lineInput}
            disabled={!terminal.running || !canWrite}
            placeholder={terminal.running ? '输入命令回车发送，或点上方屏幕直接按键' : '终端已退出，点右上角重启'}
            aria-label="向交互终端发送命令行"
            onChange={(e) => setLineInput(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-xs btn-ghost btn-icon"
            disabled={!terminal.running || !canWrite}
            title="发送并回车"
            aria-label="发送并回车"
          >
            <CornerDownLeft size={12} />
          </button>
        </form>
      </div>
      {err && <p className="it-err" role="alert">{err}</p>}
    </div>
  )
}
