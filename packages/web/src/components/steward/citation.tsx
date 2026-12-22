import { Fragment, useCallback, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, BookOpen, CircleAlert, Copy, FileText, FolderKanban, Inbox, ListChecks, PlayCircle, Radio, Workflow, type LucideIcon } from 'lucide-react'
import type { StewardCitation } from '@meshonal/core'
import { Popover, toast } from '../ui'
import { CodeBlock, Markdown } from '../../lib/markdown'
import { stripTrailingCitationBlock } from './cite-text'
import { jumpTo } from './jump'
import { filePagePath, fileFocusOf, useEntityFocus } from './focus'
import { href as routeHref, useLocation } from '../../lib/router'
import { spacePath } from '../../lib/space'
import type { RevealChunk } from './smooth-stream'

type LinkOpener = (href: string, label?: string) => { href: string; go: () => void }

/** /api/ 开头的是服务端地址（如打开运行成品的预览），不是页面路由：新标签页打开。 */
const isServerHref = (href: string) => href.startsWith('/api/')

/** 点站内链接 / 引用：指向需求里的产物时，Solo 在右侧面板打开、别处去需求的产物页；服务端地址新开标签页；其余照常跳转并高亮。 */
function useLinkOpener(): LinkOpener {
  const focus = useEntityFocus()
  const { spaceId } = useLocation()
  return useCallback((href: string, label?: string) => {
    if (isServerHref(href)) return { href, go: () => void window.open(href, '_blank', 'noopener') }
    const file = fileFocusOf(href, spaceId)
    if (!file) return { href: routeHref(href), go: () => jumpTo(href, label) }
    const page = spacePath(file.ref.spaceId!, filePagePath(file))
    return { href: page, go: () => (focus ? focus.open(file) : jumpTo(page, label)) }
  }, [focus, spaceId])
}

const KIND: Record<NonNullable<StewardCitation['kind']>, { icon: LucideIcon; label: string }> = {
  space: { icon: FolderKanban, label: '空间' },
  requirement: { icon: ListChecks, label: '需求' },
  run: { icon: PlayCircle, label: '运行' },
  node: { icon: Workflow, label: '节点' },
  workflow: { icon: Workflow, label: 'workflow' },
  knowledge: { icon: BookOpen, label: '知识库' },
  file: { icon: FileText, label: '文件' },
  event: { icon: Radio, label: '事件' },
  attention: { icon: Inbox, label: '待办' },
  risk: { icon: CircleAlert, label: '风险' },
}

export const citationKind = (c: StewardCitation) => KIND[c.kind ?? 'event'] ?? KIND.event

/** 正文里的 [n]：悬停 250ms 预览来源，点击跳转并在目标页高亮定位。 */
export function CitationRef({ n, c }: { n: number; c: StewardCitation }) {
  const opener = useLinkOpener()
  const ref = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const show = () => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(true), 250)
  }
  const hide = () => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(false), 120)
  }
  const k = citationKind(c)
  const Icon = k.icon
  const path = c.href.replace(/^\/s\/[^/]+/, '').split('?')[0]
  return (
    <>
      <button
        ref={ref}
        type="button"
        className="stw-cite pressable"
        aria-label={`来源 ${n}：${c.label}`}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onClick={() => {
          setOpen(false)
          opener(c.href, c.label).go()
        }}
      >
        {n}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={ref} placement="top-start" className="stw-cite-pop">
        <div onMouseEnter={show} onMouseLeave={hide} className="stw-cite-card">
          <span className="stw-cite-kind">
            <Icon aria-hidden />
            {k.label}
          </span>
          <span className="stw-cite-label">{c.label}</span>
          <span className="stw-cite-path mono truncate">{path}</span>
          <span className="stw-cite-go">
            {isServerHref(c.href) ? '点击在新标签页打开' : '点击跳转并定位'} <ArrowUpRight aria-hidden />
          </span>
        </div>
      </Popover>
    </>
  )
}

/** 将落在活跃前沿扫光窗口内的文本切片包进不可变 key 的渐显 span；已落定前缀直接原样返回，零额外 DOM。 */
export function renderGlintSlice(str: string, strStart: number | undefined, chunks: RevealChunk[] | undefined, key: string): ReactNode {
  if (!str || !chunks?.length || strStart === undefined) return str
  const firstStart = chunks[0]!.start
  const strEnd = strStart + str.length
  if (strEnd <= firstStart) return str

  const out: ReactNode[] = []
  let cursor = strStart
  if (cursor < firstStart) {
    out.push(str.slice(0, firstStart - strStart))
    cursor = firstStart
  }
  for (const c of chunks) {
    if (c.end <= cursor) continue
    if (c.start >= strEnd) break
    if (c.start > cursor) {
      out.push(str.slice(cursor - strStart, c.start - strStart))
      cursor = c.start
    }
    const segEnd = Math.min(strEnd, c.end)
    if (segEnd > cursor) {
      out.push(
        <span key={`${key}-g${c.id}`} className="stw-stream-glint">
          {str.slice(cursor - strStart, segEnd - strStart)}
        </span>,
      )
      cursor = segEnd
    }
  }
  if (cursor < strEnd) {
    const tailId = chunks[chunks.length - 1]!.id
    out.push(
      <span key={`${key}-g${tailId}-e`} className="stw-stream-glint">
        {str.slice(cursor - strStart)}
      </span>,
    )
  }
  return out
}

const isOffsetInTail = (offset: number | undefined, chunks: RevealChunk[] | undefined): boolean =>
  Boolean(offset !== undefined && chunks?.length && offset >= chunks[0]!.start)

/** 粗体、行内代码、Markdown 链接 [文字](/站内路径 或 http(s) 地址)、指向引用的链接 [文字]([n])、[n] 引用、以及漏写方括号的裸站内路径 (/s/...)。 */
const INLINE =
  /(\*\*[^*]+\*\*)|(`[^`]+`)|\[([^\]\n]+)\]\(((?:\/|https?:\/\/)[^)\s]*)\)|\[([^\]\n]+)\]\(\[(\d+)\]\)|(\[\d+\])|[（(](\/(?:s|api)\/[^)\s）]+)[）)]/g

function inline(text: string, cites: StewardCitation[] | undefined, key: string, opener: LinkOpener, baseOffset?: number, chunks?: RevealChunk[]): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  let i = 0
  const offsetOf = (idx: number) => (baseOffset === undefined ? undefined : baseOffset + idx)
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) {
      out.push(<Fragment key={`${key}-t${i++}`}>{renderGlintSlice(text.slice(last, m.index), offsetOf(last), chunks, `${key}-t${i}`)}</Fragment>)
    }
    const k = `${key}-${i++}`
    const tokOffset = offsetOf(m.index)
    const freshCls = isOffsetInTail(tokOffset, chunks) ? ' stw-stream-glint' : ''
    if (m[1]) out.push(<strong key={k}>{inline(m[1].slice(2, -2), cites, k, opener, tokOffset === undefined ? undefined : tokOffset + 2, chunks)}</strong>)
    else if (m[2]) out.push(<code key={k} className={freshCls ? 'stw-stream-glint' : undefined}>{m[2].slice(1, -1)}</code>)
    else if (m[3] && m[4]) {
      const href = m[4]
      const link = href.startsWith('/') ? opener(href, m[3]) : undefined
      // 站内路径走 jumpTo（带空间前缀与高亮），产物文件在右侧面板打开，外链新开标签页
      out.push(
        link ? (
          <a key={k} href={link.href} className={`stw-link${freshCls}`} onClick={(e) => (e.preventDefault(), link.go())}>
            {m[3]}
          </a>
        ) : (
          <a key={k} href={href} className={`stw-link${freshCls}`} target="_blank" rel="noreferrer noopener">
            {m[3]}
          </a>
        ),
      )
    } else if (m[5] && m[6]) {
      // 模型有时把引用写成链接目标：用引用的地址做链接，后面仍带来源角标
      const n = Number(m[6])
      const c = cites?.[n - 1]
      const link = c && opener(c.href, c.label)
      out.push(
        link && c ? (
          <Fragment key={k}>
            <a href={link.href} className={`stw-link${freshCls}`} onClick={(e) => (e.preventDefault(), link.go())}>
              {m[5]}
            </a>
            <CitationRef n={n} c={c} />
          </Fragment>
        ) : (
          <Fragment key={k}>{renderGlintSlice(m[5], tokOffset === undefined ? undefined : tokOffset + 1, chunks, k)}</Fragment>
        ),
      )
    } else if (m[7]) {
      const n = Number(m[7].slice(1, -1))
      const c = cites?.[n - 1]
      out.push(c ? <CitationRef key={k} n={n} c={c} /> : <Fragment key={k}>{renderGlintSlice(m[7], tokOffset, chunks, k)}</Fragment>)
    } else if (m[8]) {
      // 模型偶发把站内路径直接写在括号里（如「运行轨迹 run-xxx(/s/dataleap/...)」）：收成干净的引用角标或可点链接，不裸露长路由
      const href = m[8]
      const ci = cites?.findIndex((c) => c.href === href) ?? -1
      if (ci >= 0) {
        out.push(<CitationRef key={k} n={ci + 1} c={cites![ci]!} />)
      } else {
        const link = opener(href)
        out.push(
          <a key={k} href={link.href} className={`stw-link${freshCls}`} title={href} onClick={(e) => (e.preventDefault(), link.go())}>
            查看
            <ArrowUpRight aria-hidden />
          </a>,
        )
      }
    }
    last = m.index + m[0].length
  }
  if (last < text.length) {
    out.push(<Fragment key={`${key}-e`}>{renderGlintSlice(text.slice(last), offsetOf(last), chunks, `${key}-e`)}</Fragment>)
  }
  return out
}

/** 代码块右上角带复制：管家给的代码（HTML、配置）常要原样拿去用。 */
function StewardCode({ lang, code, offset, chunks }: { lang: string; code: string; offset?: number; chunks?: RevealChunk[] }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      toast('已复制代码', { tone: 'success', duration: 2000 })
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }
  const hasGlint = Boolean(chunks?.length && offset !== undefined && lang !== 'diff' && offset + code.length > chunks[0]!.start)
  return (
    <div className="stw-code">
      {hasGlint ? (
        <pre className="md-code" data-lang={lang || undefined}>
          <code>{renderGlintSlice(code, offset, chunks, 'code')}</code>
        </pre>
      ) : (
        <CodeBlock lang={lang} code={code} />
      )}
      <button type="button" className="btn btn-ghost btn-icon btn-sm stw-code-copy" title="复制代码" aria-label="复制代码" onClick={() => void copy()}>
        <Copy />
      </button>
    </div>
  )
}

/** 渐进式来源清单：用户点开底栏「N 个来源」后展示干净的可点击来源条目，不暴露原始站内路由。 */
export function CitationList({ citations }: { citations: StewardCitation[] }) {
  const opener = useLinkOpener()
  return (
    <ul className="stw-sources-list" aria-label="引用来源">
      {citations.map((c, i) => {
        const k = citationKind(c)
        const Icon = k.icon
        const link = opener(c.href, c.label)
        return (
          <li key={`${i}-${c.href}`}>
            <a
              href={link.href}
              className="stw-source-item"
              onClick={(e) => {
                e.preventDefault()
                link.go()
              }}
            >
              <span className="stw-source-num num">{i + 1}</span>
              <Icon className="stw-source-icon" aria-hidden />
              <span className="stw-source-label truncate">{c.label}</span>
              <span className="stw-source-kind">{k.label}</span>
              <ArrowUpRight className="stw-source-go" aria-hidden />
            </a>
          </li>
        )
      })}
    </ul>
  )
}

/**
 * 管家正文：用 lib/markdown 渲染标题、列表（含有序）、表格、代码块、引用；行内是粗体、行内代码、链接、[n] 引用；
 * 段内换行保留。自动裁掉模型手写在文末的原始路由「引用：」块（底栏来源抽屉已结构化承接）。
 */
export function StewardText({
  text,
  citations,
  streaming,
  preamble,
  chunks,
  revealing,
  sweeping,
  stripCitations = true,
}: {
  text: string
  citations?: StewardCitation[]
  streaming?: boolean
  preamble?: boolean
  chunks?: RevealChunk[]
  revealing?: boolean
  sweeping?: boolean
  /** 外部已裁过文末引用块时可传 false，避免流式收尾阶段重复裁剪。 */
  stripCitations?: boolean
}) {
  const opener = useLinkOpener()
  const display = streaming || !stripCitations ? text : stripTrailingCitationBlock(text)
  return (
    <div
      className="stw-text"
      data-streaming={streaming || undefined}
      data-revealing={revealing || undefined}
      data-sweeping={sweeping || undefined}
      data-preamble={preamble || undefined}
    >
      <Markdown
        source={display}
        breaks
        inline={(t, key, offset) => inline(t, citations, key, opener, offset, chunks)}
        code={(lang, code, _key, offset) => <StewardCode lang={lang} code={code} offset={offset} chunks={chunks} />}
      />
    </div>
  )
}
