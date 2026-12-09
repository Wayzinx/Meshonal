import type { StewardCitation } from '@meshonal/core'

/** 去掉 [n] 引用，连同只包着引用的括号（「已交付（[1]）」→「已交付」）：复制、会话列表摘要用。 */
export const stripCitations = (text: string) => text.replace(/\s*[（(]\s*(?:\[\d+\][\s,，、]*)+[）)]/g, '').replace(/\[\d+\]/g, '')

const TRAILING_CITE_HEADER =
  /^\s*(?:#{1,6}\s+|>\s*)?(?:\*\*|__)?(?:引用|来源|参考来源|数据来源|证据来源|参考资料|Citations?|Sources?|References?)(?:\*\*|__)?\s*[:：]\s*(.*)$/i
const TRAILING_CITE_ITEM = /^\s*(?:[-*•]\s*)?(?:\[\d+\]|\d+[.)、])\s+/
const INTERNAL_ROUTE = /\/(?:s|api)\/[^\s)）]+/

/**
 * 去掉模型偶尔在回答末尾自己手写的冗余「引用：/ 来源：」原始路径列表：
 * 正文已有交互式 [n] 角标且底栏提供可展开的「来源」清单，不把 `/s/...?...` 裸路径铺在正文里。
 */
export function stripTrailingCitationBlock(text: string): string {
  const lines = text.replace(/\s+$/, '').split('\n')
  let idx = lines.length - 1
  while (idx >= 0 && !lines[idx]!.trim()) idx--
  if (idx < 0) return text

  let start = -1
  let scan = idx
  while (scan >= 0) {
    const line = lines[scan]!
    if (TRAILING_CITE_HEADER.test(line)) {
      start = scan
      break
    }
    if (!line.trim() || TRAILING_CITE_ITEM.test(line) || INTERNAL_ROUTE.test(line)) {
      scan--
      continue
    }
    break
  }
  if (start <= 0) return text

  const tail = lines.slice(start, idx + 1).join('\n')
  // 只有确认末尾块确实是在列引用编号或站内路由时才裁掉，绝不误伤普通正文
  if (!/\[\d+\]/.test(tail) && !INTERNAL_ROUTE.test(tail)) return text

  let cut = start
  while (cut > 0 && !lines[cut - 1]!.trim()) cut--
  if (cut > 0 && /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[cut - 1]!)) {
    cut--
    while (cut > 0 && !lines[cut - 1]!.trim()) cut--
  }
  const head = lines.slice(0, cut).join('\n').trimEnd()
  return head ? head : text
}

/** 历史摘要可能在 Markdown 链接中间截断，显示时仍然只留正文。 */
export const plainSummary = (text: string) => stripCitations(stripTrailingCitationBlock(text))
  .replace(/^```.*$/gm, '')
  .replace(/^\s*\|?[\s:|-]*-{2,}[\s:|-]*$/gm, '')
  .replace(/\[([^\]\n]+)\]\([^)\s]*\)?/g, '$1')
  .replace(/\*\*|__|`/g, '')
  .replace(/^#{1,6}\s+/gm, '')
  .replace(/\s*\|\s*/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

/**
 * 复制成可以直接转发的纯文本：去掉粗体 / 行内代码 / 标题 / 代码围栏等标记，链接写成「文字（地址）」，
 * [n] 留在原处，末尾按编号列出来源（站内地址补成绝对地址）。
 */
export function plainWithSources(text: string, citations: StewardCitation[] = [], origin = ''): string {
  const abs = (href: string) => (/^https?:\/\//.test(href) ? href : `${origin}${href}`)
  const body = stripTrailingCitationBlock(text)
    .replace(/^```.*\n?/gm, '')
    .replace(/\[([^\]\n]+)\]\(\[(\d+)\]\)/g, '$1[$2]')
    .replace(/\[([^\]\n]+)\]\(((?:\/|https?:\/\/)[^)\s]*)\)/g, (_, label: string, href: string) => `${label}（${abs(href)}）`)
    .replace(/\*\*|__|`/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .trim()
  if (!citations.length) return body
  return `${body}\n\n来源：\n${citations.map((c, i) => `[${i + 1}] ${c.label} ${abs(c.href)}`).join('\n')}`
}
