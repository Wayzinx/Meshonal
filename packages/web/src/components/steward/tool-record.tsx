import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownToLine, Copy } from 'lucide-react'
import { toast } from '../ui/toast.js'
import './tool-record.css'

const PREVIEW_SIDE = 3000

/** 字符串保留原文供复制，结构化记录用 JSON 表示。预览和展开共用排版后的文本。 */
export function toolRecord(value: unknown) {
  let data = value
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try {
      data = JSON.parse(value)
    } catch {
      // 工具输出可能只是以方括号开头的日志，或在记录前已被截断。
    }
  }
  let text: string
  try {
    text = typeof data === 'string' ? data : JSON.stringify(data, null, 2) ?? String(data)
  } catch {
    text = String(data)
  }
  const original = typeof value === 'string' ? value : text
  // 设备的纯文本输入在 Hub 会被包装为 { text }，首尾之间的丢失标记仍然有效。
  const truncated = /\[Meshonal 记录已截断，原文 \d+ 字节，仅保留首尾\]/.test(text)
    || (typeof data === 'object' && data !== null && (
      ('truncated' in data && data.truncated === true) || ('sourceTruncated' in data && data.sourceTruncated === true)
    ))
    || /^Warning: truncated output \(original token count: \d+\)/m.test(text)
    || /(?:…\s*[(（]输出已截断[)）]|\[已截断[^\]\n]*\])\s*$/.test(text)
    || (text.length === 20001 && /…$/.test(text))
  // 按 Unicode 码点计数、切分，避免中文扩展字和 emoji 在预览边缘变成乱码。
  const chars = Array.from(text)
  const omitted = Math.max(0, chars.length - 2 * PREVIEW_SIDE)
  return {
    original, text, truncated, total: chars.length, omitted,
    head: omitted ? chars.slice(0, PREVIEW_SIDE).join('') : '',
    tail: omitted ? chars.slice(-PREVIEW_SIDE).join('') : '',
  }
}

export function ToolRecord({ label, value }: { label: '输入' | '返回'; value: unknown }) {
  const record = useMemo(() => toolRecord(value), [value])
  const [expanded, setExpanded] = useState(false)
  const contentId = useId()
  const last = useRef<HTMLPreElement>(null)
  const preview = Boolean(record.omitted) && !expanded

  // 首尾各自可滚动。首次打开就能看到最后一行的错误，不用先滚过整段预览。
  useLayoutEffect(() => {
    const el = last.current
    if (el) el.scrollTop = preview ? el.scrollHeight : 0
  }, [preview, record])

  const end = () => {
    const el = last.current
    if (!el) return
    el.focus()
    el.scrollTop = el.scrollHeight
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(record.original)
      toast(`已复制本次记录的${label}`, { tone: 'success', duration: 2000 })
    } catch {
      toast('无法写入剪贴板，请手动选择并复制', { tone: 'failed' })
    }
  }

  return (
    <div className="stw-record">
      <div className="stw-record-head">
        <span className="stw-record-label">{label}</span>
        {record.omitted > 0 && (
          <>
            <span className="num">{record.text === record.original ? '共' : '排版后共'} {record.total} 字符</span>
            <button type="button" className="btn btn-ghost btn-sm" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}>
              {expanded ? '收起' : '展开记录'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" aria-controls={contentId} onClick={end}>
              <ArrowDownToLine aria-hidden />到末尾
            </button>
          </>
        )}
        {record.original && (
          <button type="button" className="btn btn-ghost btn-sm" title={`复制本次已记录的${label}，包括预览省略的部分`} aria-label={`复制已记录的${label}`} onClick={() => void copy()}>
            <Copy aria-hidden />复制记录
          </button>
        )}
      </div>
      {record.truncated && <p className="stw-record-note">上游已截断，查看和复制仅限已记录的部分。</p>}
      <div id={contentId} className="stw-record-text" data-preview={preview || undefined} data-expanded={expanded || undefined}>
        {preview && (
          <>
            <pre className="stw-pre" tabIndex={0} aria-label={`${label}开头`}>{record.head}</pre>
            <div className="stw-record-gap num">预览省略中间 {record.omitted} 字符</div>
          </>
        )}
        <pre className="stw-pre" ref={last} tabIndex={0} aria-label={preview ? `${label}末尾` : `已记录的${label}`}>{preview ? record.tail : record.text}</pre>
      </div>
    </div>
  )
}
