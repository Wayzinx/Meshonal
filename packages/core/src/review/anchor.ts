import type { AnchorStatus, ArtifactComment, TextAnchor } from '../types.js'

export interface AnchorVerification {
  status: AnchorStatus
  relocatedLine?: number
  relocatedEndLine?: number
}

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '')
}

/**
 * 机械核验文档锚点：先查原行范围，若行号漂移但 prefix+quote+suffix 或唯一 quote 命中则重定位，否则标 outdated。
 * 全程确定性、零 Token，绝不靠模型猜原文有没有改。
 */
export function verifyArtifactAnchor(anchor: TextAnchor | undefined, content: string): AnchorVerification {
  if (!anchor) return { status: 'unanchored' }
  const quote = anchor.quote ? normalize(anchor.quote).trim() : ''
  const norm = normalize(content)
  const lines = norm.split('\n')

  if (!quote) {
    if (anchor.startLine && anchor.startLine >= 1 && anchor.startLine <= lines.length) {
      return { status: 'valid', relocatedLine: anchor.startLine, relocatedEndLine: anchor.endLine ?? anchor.startLine }
    }
    return { status: 'outdated' }
  }

  if (anchor.startLine && anchor.startLine >= 1 && anchor.startLine <= lines.length) {
    const end = Math.min(lines.length, Math.max(anchor.startLine, anchor.endLine ?? anchor.startLine))
    const slice = lines.slice(anchor.startLine - 1, end).join('\n')
    if (slice.includes(quote)) {
      return { status: 'valid', relocatedLine: anchor.startLine, relocatedEndLine: end }
    }
  }

  // 行号漂移：优先用上下文指纹消歧，其次检查全文件唯一命中
  const candidates: number[] = []
  let idx = norm.indexOf(quote)
  while (idx !== -1) {
    candidates.push(idx)
    idx = norm.indexOf(quote, idx + 1)
  }
  if (candidates.length === 0) return { status: 'outdated' }

  const prefix = anchor.prefix ? normalize(anchor.prefix) : ''
  const suffix = anchor.suffix ? normalize(anchor.suffix) : ''
  let hitOffset: number | undefined
  if (candidates.length === 1) {
    hitOffset = candidates[0]
  } else if (prefix || suffix) {
    const narrowed = candidates.filter((pos) => {
      const before = norm.slice(Math.max(0, pos - Math.max(prefix.length, 60)), pos)
      const after = norm.slice(pos + quote.length, pos + quote.length + Math.max(suffix.length, 60))
      return (!prefix || before.endsWith(prefix)) && (!suffix || after.startsWith(suffix))
    })
    if (narrowed.length === 1) hitOffset = narrowed[0]
  }

  if (hitOffset === undefined) return { status: 'outdated' }
  const lineStart = norm.slice(0, hitOffset).split('\n').length
  const lineCount = quote.split('\n').length
  return {
    status: anchor.startLine === lineStart ? 'valid' : 'relocated',
    relocatedLine: lineStart,
    relocatedEndLine: lineStart + lineCount - 1,
  }
}

/** 核验代码 diff 锚点是否仍在统一 patch 中命中。 */
export function verifyDiffAnchor(anchor: TextAnchor | undefined, patch: string): AnchorVerification {
  if (!anchor || anchor.scope !== 'diff') return { status: 'unanchored' }
  const quote = anchor.quote ? normalize(anchor.quote).trim() : ''
  const normPatch = normalize(patch)
  if (!normPatch.trim()) return { status: 'outdated' }

  const sections = normPatch.split(/^(?=--- (?:a\/)?)/m)
  const section = sections.find((part) => {
    const m = /^--- (?:a\/)?(.+)\n\+\+\+ (?:b\/)?(.+)\n/.exec(part)
    const target = m ? (m[2] === '/dev/null' ? m[1] : m[2]) : ''
    return target === anchor.path
  })
  if (!section) return { status: 'outdated' }
  if (!quote) return { status: 'valid', relocatedLine: anchor.startLine, relocatedEndLine: anchor.endLine }

  const prefixChar = anchor.side === 'old' ? '-' : anchor.side === 'new' ? '+' : undefined
  const bodyLines = section.split('\n').filter((line) => {
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) return false
    if (prefixChar) return line.startsWith(prefixChar) || line.startsWith(' ')
    return true
  })
  const stripped = bodyLines.map((l) => (l.startsWith('+') || l.startsWith('-') || l.startsWith(' ') ? l.slice(1) : l)).join('\n')
  return stripped.includes(quote)
    ? { status: 'valid', relocatedLine: anchor.startLine, relocatedEndLine: anchor.endLine }
    : { status: 'outdated' }
}

/** 将一批人工行内批注汇编为结构化回灌 Prompt，供作者节点或 Lead 逐条修订。 */
export function formatAnnotationFeedback(comments: ArtifactComment[], summary?: string): string {
  const lines: string[] = ['以下为人工行内评审批注，请逐条修改并明确说明每条的处置结果：']
  if (summary?.trim()) lines.push('', `总览说明：${summary.trim()}`)
  lines.push('')
  comments.forEach((c, index) => {
    const kind = c.kind ?? 'comment'
    const kindLabel = kind === 'redline' ? '红线删除' : kind === 'replace' ? '替换建议' : kind === 'question' ? '待澄清' : '批注'
    const lineRange = c.anchor?.startLine
      ? c.anchor.endLine && c.anchor.endLine !== c.anchor.startLine
        ? `L${c.anchor.startLine}-L${c.anchor.endLine}`
        : `L${c.anchor.startLine}`
      : undefined
    const loc = `${c.anchor?.path ?? c.path}@v${c.version}${lineRange ? `:${lineRange}` : ''}`
    const sev = c.severity ? ` [${c.severity}]` : ''
    lines.push(`${index + 1}. (${kindLabel}${sev}) \`${loc}\``)
    if (c.anchor?.quote) lines.push(`   - 原文摘录：\`${c.anchor.quote.replace(/\n/g, ' ⏎ ').slice(0, 240)}\``)
    if (c.anchor?.selector) lines.push(`   - 页面选择器：\`${c.anchor.selector}\``)
    lines.push(`   - 意见：${c.body}`)
    if (kind === 'replace' && c.replacement !== undefined) {
      lines.push(`   - 建议替换为：\`${c.replacement.replace(/\n/g, ' ⏎ ').slice(0, 320)}\``)
    }
  })
  return lines.join('\n')
}
