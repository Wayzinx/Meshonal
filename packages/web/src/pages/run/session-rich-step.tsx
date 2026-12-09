import { useMemo, useState } from 'react'
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  FileDiff,
  FilePen,
  FilePlus2,
  Folder,
  Image as ImageIcon,
  SquareTerminal,
} from 'lucide-react'
import { AgentIcon } from '../../components/steward/talk-picker'
import { Dialog, StatusDot, toast } from '../../components/ui'
import { harnessDisplayName } from '../../lib/execution-board'
import { fmtDuration } from '../../lib/format'
import {
  parseInlineEditDiff,
  parseSubagentCall,
  parseTerminalCommand,
  type InspectorTabId,
  type SubagentCallItem,
} from './session-inspector-model'
import './session-rich-step.css'

const DATA_IMAGE_RE = /data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]{24,}/g

/** 安全地将原始 SVG 文本编码为 data URL，供 <img src> 渲染，避免直接注入 HTML。 */
export function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

interface InlineMediaThumb {
  id: string
  title: string
  src: string
  ext: string
}

function extractStepMedia(toolId: string, output?: string): InlineMediaThumb[] {
  if (!output) return []
  const items: InlineMediaThumb[] = []
  let idx = 0
  for (const m of output.matchAll(DATA_IMAGE_RE)) {
    const src = m[0]
    const ext = /data:image\/([a-z0-9+]+)/i.exec(src)?.[1]?.replace('+xml', '') ?? 'png'
    items.push({ id: `inline-${toolId}-${idx++}`, title: `工具输出截图 #${idx}`, src, ext })
    if (items.length >= 4) break
  }
  const trimmed = output.trim()
  if (!items.length && trimmed.startsWith('<svg') && trimmed.includes('</svg>')) {
    items.push({ id: `svg-${toolId}`, title: 'SVG 输出预览', src: svgToDataUrl(trimmed), ext: 'svg' })
  }
  return items
}

function splitPath(filePath: string): { dir: string; base: string } {
  const slash = filePath.lastIndexOf('/')
  if (slash < 0) return { dir: '', base: filePath }
  return { dir: filePath.slice(0, slash + 1), base: filePath.slice(slash + 1) }
}

function RawToolView({ input, output, bare }: { input: string; output?: string; bare?: boolean }) {
  return (
    <div className={`srs-raw${bare ? ' is-bare' : ''}`}>
      <div className="srs-raw-label">输入</div>
      <pre className="mono">{input.length > 4000 ? `${input.slice(0, 4000)}\n(已截断，共 ${input.length} 字符)` : input}</pre>
      {output !== undefined && (
        <>
          <div className="srs-raw-label">输出</div>
          <pre className="mono">{output.length > 4000 ? `${output.slice(0, 4000)}\n(已截断，共 ${output.length} 字符)` : output}</pre>
        </>
      )}
    </div>
  )
}

function InlineMediaStrip({
  items,
  onOpenInspector,
}: {
  items: InlineMediaThumb[]
  onOpenInspector?: (tab: InspectorTabId, highlightId?: string) => void
}) {
  const [preview, setPreview] = useState<InlineMediaThumb | null>(null)
  if (!items.length) return null

  return (
    <div className="srs-media-box">
      <div className="srs-media-head">
        <span>内联图片预览（{items.length}）</span>
        {onOpenInspector && (
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => onOpenInspector('media', items[0]?.id)}
          >
            <ImageIcon size={12} />
            图片面板
          </button>
        )}
      </div>
      <div className="srs-media-strip">
        {items.map((img) => (
          <button
            key={img.id}
            type="button"
            className="srs-media-thumb pressable"
            title={`点击放大查看：${img.title}`}
            onClick={() => setPreview(img)}
          >
            <img src={img.src} alt={img.title} loading="lazy" />
          </button>
        ))}
      </div>
      <Dialog
        open={preview !== null}
        onClose={() => setPreview(null)}
        size="lg"
        title={preview?.title ?? '图片预览'}
        footer={
          preview ? (
            <>
              {onOpenInspector && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    const id = preview.id
                    setPreview(null)
                    onOpenInspector('media', id)
                  }}
                >
                  <ImageIcon size={13} />
                  在图片面板打开
                </button>
              )}
              <a className="btn btn-sm btn-primary" href={preview.src} download={`${preview.id}.${preview.ext}`}>
                <Download size={13} />
                下载图片
              </a>
            </>
          ) : undefined
        }
      >
        {preview && (
          <div className="srs-lightbox-stage">
            <img className="srs-lightbox-img" src={preview.src} alt={preview.title} />
          </div>
        )}
      </Dialog>
    </div>
  )
}

export interface SessionRichStepProps {
  id: string
  tool: string
  input: string
  output?: string
  ok?: boolean
  running?: boolean
  ms?: number
  ts?: string
  onOpenInspector?: (tab: InspectorTabId, highlightId?: string) => void
  onOpenSubagent?: (sub: SubagentCallItem) => void
}

const MODE_LABEL = {
  edit: '编辑',
  write: '写入',
  patch: '补丁',
} as const

/**
 * 活动步骤展开后的富内容视图：
 * - 文件编辑/写入/补丁 → Codex 紧凑统一 Diff 卡片 + 原始参数切换
 * - 终端命令 → 命令栏 / cwd / 退出码 / 可复制命令 / 输出滚动块 + 终端面板直达
 * - 子 Agent 委派 → 角色、品牌图标、运行环、指令与摘要 + 子会话/子 Agent 面板直达
 * - 其他工具 → 整洁原始输入/输出；若输出含图片/SVG 则附带可点击缩略条
 */
export function SessionRichStep({
  id,
  tool,
  input,
  output,
  ok,
  running = false,
  ms,
  ts = '',
  onOpenInspector,
  onOpenSubagent,
}: SessionRichStepProps) {
  const [showRaw, setShowRaw] = useState(false)
  const [copied, setCopied] = useState(false)
  const [fullOut, setFullOut] = useState(false)

  const editDiff = useMemo(() => parseInlineEditDiff(tool, input), [tool, input])
  const terminalCmd = useMemo(() => (editDiff ? null : parseTerminalCommand(tool, input, output)), [editDiff, tool, input, output])
  const subagent = useMemo(
    () => (editDiff || terminalCmd ? null : parseSubagentCall(tool, input, output, { id, ok, running, ms, ts })),
    [editDiff, terminalCmd, tool, input, output, id, ok, running, ms, ts],
  )
  const media = useMemo(() => extractStepMedia(id, output), [id, output])

  async function copyCommand(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      toast('已复制命令', { tone: 'success', duration: 1800 })
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }

  if (editDiff) {
    const { dir, base } = splitPath(editDiff.filePath)
    const ModeIcon = editDiff.mode === 'write' ? FilePlus2 : editDiff.mode === 'patch' ? FileDiff : FilePen
    return (
      <div className="srs-wrap">
        <div className="srs-card">
          <div className="srs-head">
            <div className="srs-head-main">
              <ModeIcon className="srs-head-icon" aria-hidden />
              <span className="srs-path mono truncate" title={editDiff.filePath}>
                {dir && <span className="faint">{dir}</span>}
                {base}
              </span>
              <span className="srs-mode">{MODE_LABEL[editDiff.mode]}</span>
            </div>
            <div className="srs-head-actions">
              <span className="srs-stat mono num" aria-label={`新增 ${editDiff.add} 行，删除 ${editDiff.del} 行`}>
                {editDiff.add > 0 && <span className="is-add">+{editDiff.add}</span>}
                {editDiff.del > 0 && <span className="is-del">−{editDiff.del}</span>}
              </span>
              <button
                type="button"
                className={`btn btn-xs${showRaw ? ' btn-primary' : ' btn-ghost'}`}
                onClick={() => setShowRaw((v) => !v)}
              >
                <Code2 size={12} />
                原始参数
              </button>
            </div>
          </div>
          {showRaw ? (
            <RawToolView input={input} output={output} />
          ) : (
            <>
              <div className="srs-diff-scroll mono" role="region" aria-label={`${editDiff.filePath} 变更预览`}>
                {editDiff.lines.map((line, i) => (
                  <div key={i} className="srs-diff-line" data-kind={line.kind}>
                    {line.kind !== 'hunk' && (
                      <span className="srs-diff-sign" aria-hidden>
                        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                      </span>
                    )}
                    <span className="srs-diff-code">{line.text}</span>
                  </div>
                ))}
              </div>
              {editDiff.truncated && (
                <div className="srs-foot-bar">
                  <span>仅展示前 {editDiff.lines.length} 行变更</span>
                  {onOpenInspector ? (
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => onOpenInspector('code')}>
                      在代码面板查看全部
                    </button>
                  ) : (
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => setShowRaw(true)}>
                      查看原始参数
                    </button>
                  )}
                </div>
              )}
              {ok === false && output?.trim() && <div className="srs-err-banner mono">{output.trim()}</div>}
            </>
          )}
        </div>
        <InlineMediaStrip items={media} onOpenInspector={onOpenInspector} />
      </div>
    )
  }

  if (terminalCmd) {
    const failed = ok === false || (terminalCmd.exitCode !== undefined && terminalCmd.exitCode !== 0)
    const exitTone = running ? 'running' : failed ? 'failed' : ok === true || terminalCmd.exitCode === 0 ? 'success' : undefined
    const exitLabel = running
      ? '运行中'
      : terminalCmd.exitCode !== undefined
        ? terminalCmd.exitCode === 0
          ? '0'
          : `退出码 ${terminalCmd.exitCode}`
        : ok === false
          ? '失败'
          : ok === true
            ? '0'
            : undefined
    const rawOut = output ?? ''
    const outClipped = !fullOut && rawOut.length > 5000
    const shownOut = outClipped ? rawOut.slice(0, 5000) : rawOut
    const isMultilineCmd = terminalCmd.command.includes('\n')
    const headCmd = isMultilineCmd ? terminalCmd.command.split('\n')[0]! : terminalCmd.command

    return (
      <div className="srs-wrap">
        <div className="srs-card">
          <div className="srs-head">
            <div className="srs-head-main">
              <span className="srs-prompt mono" aria-hidden>$</span>
              <span className="srs-cmd mono truncate" title={terminalCmd.command}>
                {headCmd}
              </span>
            </div>
            <div className="srs-head-actions">
              {exitLabel && (
                <span className="srs-exit mono num" data-tone={exitTone}>
                  {running && <StatusDot tone="running" pulse />}
                  {exitLabel}
                </span>
              )}
              <button
                type="button"
                className="btn btn-xs btn-ghost btn-icon"
                title="复制命令"
                aria-label="复制命令"
                onClick={() => void copyCommand(terminalCmd.command)}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
              </button>
              {onOpenInspector && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => onOpenInspector('terminal', id)}
                >
                  <SquareTerminal size={12} />
                  在终端面板查看
                </button>
              )}
            </div>
          </div>
          {terminalCmd.cwd && (
            <div className="srs-subbar mono">
              <Folder aria-hidden />
              <span className="truncate" title={terminalCmd.cwd}>{terminalCmd.cwd}</span>
            </div>
          )}
          {isMultilineCmd && <pre className="srs-cmd-multi mono">{terminalCmd.command}</pre>}
          {shownOut ? (
            <pre className="srs-term-out mono">{shownOut}</pre>
          ) : (
            <div className="srs-term-empty">{running ? '等待命令输出' : '无终端输出'}</div>
          )}
          {outClipped && (
            <div className="srs-foot-bar">
              <span className="num">已截断输出（共 {rawOut.length.toLocaleString()} 字符）</span>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => setFullOut(true)}>
                展开全部
              </button>
            </div>
          )}
        </div>
        <InlineMediaStrip items={media} onOpenInspector={onOpenInspector} />
      </div>
    )
  }

  if (subagent) {
    const canJump = Boolean((subagent.targetRunId || subagent.targetNodeId) && onOpenSubagent)
    return (
      <div className="srs-wrap">
        <div className="srs-card">
          <div className="srs-sub-head">
            {subagent.status === 'running' ? (
              <StatusDot tone="running" pulse />
            ) : subagent.status === 'failed' ? (
              <AlertCircle size={13} className="srs-sub-fail" aria-hidden />
            ) : (
              <CheckCircle2 size={13} className="srs-sub-ok" aria-hidden />
            )}
            {subagent.harness && <AgentIcon harness={subagent.harness} size={14} />}
            <span className="srs-sub-title truncate" title={subagent.title}>{subagent.title}</span>
            {subagent.role && <span className="srs-role-tag">{subagent.role}</span>}
            {subagent.harness && <span className="srs-sub-harness">{harnessDisplayName(subagent.harness)}</span>}
            {subagent.ms !== undefined && subagent.ms > 0 && (
              <span className="faint mono num">{fmtDuration(subagent.ms)}</span>
            )}
          </div>
          {showRaw ? (
            <RawToolView input={input} output={output} />
          ) : (
            (subagent.prompt || subagent.summary) && (
              <div className="srs-sub-body">
                {subagent.prompt && (
                  <p className="srs-sub-prompt" title={subagent.prompt}>
                    {subagent.prompt}
                  </p>
                )}
                {subagent.summary && <p className="srs-sub-summary">{subagent.summary}</p>}
              </div>
            )
          )}
          <div className="srs-sub-foot">
            {canJump && (
              <button type="button" className="btn btn-xs btn-primary" onClick={() => onOpenSubagent!(subagent)}>
                <ArrowUpRight size={12} />
                进入子会话
              </button>
            )}
            {onOpenInspector && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => onOpenInspector('subagents', subagent.id)}
              >
                在子 Agent 面板查看
              </button>
            )}
            <button
              type="button"
              className={`btn btn-xs srs-sub-raw-btn${showRaw ? ' btn-primary' : ' btn-ghost'}`}
              onClick={() => setShowRaw((v) => !v)}
            >
              <Code2 size={12} />
              原始参数
            </button>
          </div>
        </div>
        <InlineMediaStrip items={media} onOpenInspector={onOpenInspector} />
      </div>
    )
  }

  return (
    <div className="srs-wrap">
      <InlineMediaStrip items={media} onOpenInspector={onOpenInspector} />
      <RawToolView input={input} output={output} bare />
    </div>
  )
}

/** 在活动过程组下直接露出的子 Agent 快捷行，运行中带 Codex 细环动画，支持一键直达子会话或面板。 */
export function SubagentInlineList({
  items,
  onOpenInspector,
  onOpenSubagent,
}: {
  items: SubagentCallItem[]
  onOpenInspector?: (tab: InspectorTabId, highlightId?: string) => void
  onOpenSubagent?: (sub: SubagentCallItem) => void
}) {
  if (!items.length) return null
  return (
    <div className="srs-sub-strip" aria-label="本组子 Agent 调用">
      {items.map((sub) => {
        const canJump = Boolean((sub.targetRunId || sub.targetNodeId) && onOpenSubagent)
        const handleClick = () => {
          if (canJump) onOpenSubagent!(sub)
          else onOpenInspector?.('subagents', sub.id)
        }
        return (
          <button
            key={sub.id}
            type="button"
            className="srs-sub-pill pressable"
            data-status={sub.status}
            title={sub.prompt ?? sub.title}
            onClick={handleClick}
          >
            {sub.status === 'running' ? (
              <StatusDot tone="running" pulse />
            ) : sub.status === 'failed' ? (
              <AlertCircle size={13} className="srs-sub-fail" aria-hidden />
            ) : (
              <CheckCircle2 size={13} className="srs-sub-ok" aria-hidden />
            )}
            {sub.harness && <AgentIcon harness={sub.harness} size={13} />}
            <span className="srs-sub-title truncate">{sub.title}</span>
            {sub.role && <span className="srs-role-tag">{sub.role}</span>}
            {sub.ms !== undefined && sub.ms > 0 && <span className="faint mono num">{fmtDuration(sub.ms)}</span>}
            {(canJump || onOpenInspector) && (
              <span className="srs-sub-pill-action">
                {canJump ? '进入子会话' : '查看'}
                <ArrowUpRight size={12} aria-hidden />
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
