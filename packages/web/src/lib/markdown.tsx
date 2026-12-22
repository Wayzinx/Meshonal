import { Fragment, type ReactNode } from 'react'
import './markdown.css'

/**
 * 轻量 Markdown 渲染：标题、段落、列表（可嵌套）、代码块（diff 着色）、表格、引用、分隔线、
 * 行内代码、粗体、斜体、链接。直接生成 React 元素，不拼 HTML，天然防注入。
 * 管家正文也用它：行内换成自己的渲染（[n] 引用、站内跳转），段内换行保留，代码块外面加复制按钮。
 */

/** 行内渲染：文本 → React 节点；key 作为子节点 key 的前缀；offset 为该段在原始规范化 Markdown 中的字符偏移。 */
export type InlineRenderer = (text: string, key: string, offset?: number) => ReactNode[]
export interface MarkdownProps {
  source: string
  inline?: InlineRenderer
  /** 段落里的单个换行渲染成 <br>（对话正文）；默认按 Markdown 折成空格（文档）。 */
  breaks?: boolean
  /** 自定义代码块外观；默认 CodeBlock。 */
  code?: (lang: string, code: string, key: string, offset?: number) => ReactNode
  /** 内部递归（如引用块）传递相对根源码的起始偏移。 */
  baseOffset?: number
}

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)\s]+\))|(\*[^*\s][^*]*\*)/g

function inline(text: string, keyBase = ''): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  let i = 0
  for (const m of text.matchAll(INLINE)) {
    const idx = m.index
    if (idx > last) out.push(text.slice(last, idx))
    const tok = m[0]
    const key = `${keyBase}-${i++}`
    if (m[1]) out.push(<code key={key}>{tok.slice(1, -1)}</code>)
    else if (m[2]) out.push(<strong key={key}>{inline(tok.slice(2, -2), key)}</strong>)
    else if (m[3]) {
      const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok)!
      const url = lm[2]!
      const safe = /^(https?:|mailto:|#|\/)/.test(url) ? url : '#'
      out.push(
        <a key={key} href={safe} target={safe.startsWith('http') ? '_blank' : undefined} rel="noreferrer">
          {inline(lm[1]!, key)}
        </a>,
      )
    } else if (m[4]) out.push(<em key={key}>{inline(tok.slice(1, -1), key)}</em>)
    last = idx + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

interface ListItem {
  text: string[]
  offset: number
  children: ListNode | null
}
interface ListNode {
  ordered: boolean
  start: number
  items: ListItem[]
}

const LIST_RE = /^(\s*)([-*+]|\d+\.)\s+(.*)$/

function parseList(lines: Array<{ text: string; offset: number }>): ListNode {
  const indents = lines.map((l) => LIST_RE.exec(l.text)?.[1]!.length).filter((n): n is number => n !== undefined)
  const baseIndent = indents.length ? Math.min(...indents) : 0
  const first = lines.map((l) => LIST_RE.exec(l.text)).find((m): m is RegExpExecArray => m !== null)
  const ordered = first ? /\d/.test(first[2]!) : false
  const node: ListNode = { ordered, start: ordered && first ? parseInt(first[2]!, 10) : 1, items: [] }
  let i = 0
  while (i < lines.length) {
    const entry = lines[i]!
    const line = entry.text
    const m = LIST_RE.exec(line)
    if (m && m[1]!.length <= baseIndent) {
      const contentOffset = entry.offset + (line.length - m[3]!.length)
      node.items.push({ text: [m[3]!], offset: contentOffset, children: null })
      i++
      continue
    }
    // 更深缩进：子列表或续行；每次循环严格推进 i，绝不死循环
    const start = i
    const sub: Array<{ text: string; offset: number }> = []
    while (i < lines.length) {
      const mm = LIST_RE.exec(lines[i]!.text)
      if (mm && mm[1]!.length <= baseIndent) break
      sub.push(lines[i]!)
      i++
    }
    if (i === start) {
      // 防御兜底：确保任何畸形缩进都不会卡住
      if (node.items.length) node.items[node.items.length - 1]!.text.push(line.trim())
      else node.items.push({ text: [line.trim()], offset: entry.offset, children: null })
      i++
      continue
    }
    const item = node.items[node.items.length - 1]
    if (!item) {
      const text = sub.map((l) => l.text.trim()).filter(Boolean)
      if (text.length) node.items.push({ text, offset: sub[0]!.offset, children: null })
      continue
    }
    const firstChildList = sub.findIndex((l) => LIST_RE.test(l.text))
    if (firstChildList === -1) {
      item.text.push(...sub.map((l) => l.text.trim()).filter(Boolean))
    } else {
      const lead = sub.slice(0, firstChildList).map((l) => l.text.trim()).filter(Boolean)
      if (lead.length) item.text.push(...lead)
      const childLines = sub.slice(firstChildList).filter((l) => l.text.trim())
      if (childLines.length) item.children = parseList(childLines)
    }
  }
  return node
}

function renderList(node: ListNode, key: string, render: InlineRenderer): ReactNode {
  const items = node.items.map((it, i) => (
    <li key={i}>
      {render(it.text.join(' '), `${key}-${i}`, it.offset)}
      {it.children && renderList(it.children, `${key}-${i}-c`, render)}
    </li>
  ))
  return node.ordered ? (
    <ol key={key} start={node.start}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  )
}

const splitRow = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim())

export function CodeBlock({ lang, code }: { lang: string; code: string }) {
  if (lang === 'diff') {
    return (
      <pre className="md-code md-diff">
        {code.split('\n').map((l, i) => (
          <span key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : undefined}>
            {l || ' '}
            {'\n'}
          </span>
        ))}
      </pre>
    )
  }
  return (
    <pre className="md-code" data-lang={lang || undefined}>
      <code>{code}</code>
    </pre>
  )
}

export function Markdown({ source, inline: render = inline, breaks, code, baseOffset = 0 }: MarkdownProps) {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const lineOffsets: number[] = []
  let acc = baseOffset
  for (const l of lines) {
    lineOffsets.push(acc)
    acc += l.length + 1
  }
  const blocks: ReactNode[] = []
  let i = 0
  let k = 0
  while (i < lines.length) {
    const line = lines[i]!
    const lineOffset = lineOffsets[i]!
    const key = `b${k++}`
    if (!line.trim()) {
      i++
      continue
    }
    const fence = /^```(\w*)/.exec(line)
    if (fence) {
      const body: string[] = []
      const codeStart = lineOffsets[i + 1] ?? lineOffset + line.length + 1
      i++
      while (i < lines.length && !lines[i]!.startsWith('```')) body.push(lines[i++]!)
      i++
      blocks.push(code ? <Fragment key={key}>{code(fence[1] ?? '', body.join('\n'), key, codeStart)}</Fragment> : <CodeBlock key={key} lang={fence[1] ?? ''} code={body.join('\n')} />)
      continue
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line)
    if (h) {
      const level = h[1]!.length
      const contentOffset = lineOffset + (line.length - h[2]!.length)
      const content = render(h[2]!, key, contentOffset)
      blocks.push(level === 1 ? <h1 key={key}>{content}</h1> : level === 2 ? <h2 key={key}>{content}</h2> : level === 3 ? <h3 key={key}>{content}</h3> : <h4 key={key}>{content}</h4>)
      i++
      continue
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push(<hr key={key} />)
      i++
      continue
    }
    if (line.startsWith('>')) {
      const body: string[] = []
      const firstLine = line
      const trimPrefix = firstLine.length - firstLine.replace(/^>\s?/, '').length
      while (i < lines.length && lines[i]!.startsWith('>')) body.push(lines[i++]!.replace(/^>\s?/, ''))
      blocks.push(
        <blockquote key={key}>
          <Markdown source={body.join('\n')} inline={render} breaks={breaks} code={code} baseOffset={lineOffset + trimPrefix} />
        </blockquote>,
      )
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]!)) {
      const headOffset = lineOffset
      const head = splitRow(line)
      const align = splitRow(lines[i + 1]!).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : undefined))
      i += 2
      const rows: Array<{ cells: string[]; offset: number }> = []
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push({ cells: splitRow(lines[i]!), offset: lineOffsets[i]! })
        i++
      }
      blocks.push(
        <div className="md-table-wrap" key={key}>
          <table>
            <thead>
              <tr>
                {head.map((c, j) => (
                  <th key={j} style={{ textAlign: align[j] }}>
                    {render(c, `${key}h${j}`, headOffset)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {head.map((_, j) => (
                    <td key={j} style={{ textAlign: align[j] }}>
                      {render(r.cells[j] ?? '', `${key}r${ri}c${j}`, r.offset)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }
    if (LIST_RE.test(line)) {
      const body: Array<{ text: string; offset: number }> = []
      while (i < lines.length && (LIST_RE.test(lines[i]!) || (/^\s{2,}\S/.test(lines[i]!) && body.length > 0))) {
        body.push({ text: lines[i]!, offset: lineOffsets[i]! })
        i++
      }
      blocks.push(renderList(parseList(body), key, render))
      continue
    }
    const para: Array<{ text: string; offset: number }> = []
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,4}\s|```|>|\s*([-*+]|\d+\.)\s)/.test(lines[i]!)) {
      para.push({ text: lines[i]!, offset: lineOffsets[i]! })
      i++
    }
    if (para.length === 0) {
      para.push({ text: lines[i]!, offset: lineOffsets[i]! })
      i++
    }
    blocks.push(
      <p key={key}>
        {breaks
          ? para.map((l, li) => (
              <Fragment key={li}>
                {li > 0 && <br />}
                {render(l.text, `${key}-${li}`, l.offset)}
              </Fragment>
            ))
          : render(para.map((p) => p.text).join(' '), key, para[0]!.offset)}
      </p>,
    )
  }
  return <div className="md">{blocks.map((b, j) => <Fragment key={j}>{b}</Fragment>)}</div>
}
