import type { StewardBlock, StewardMessage } from '@meshonal/core'
import { LANE_LABEL } from '../viz/lane'
import { stripCitations, stripTrailingCitationBlock } from './cite-text'

// 只摘录卡片显示的文字和快照；不展开动作、候选、隐藏字段或目标对象。
function blockLines(block: StewardBlock): string[] {
  switch (block.type) {
    case 'stats': return block.items.map((x) => `${x.label} ${x.value}${x.unit ?? ''}`)
    case 'bars': return block.items.map((x) => `${x.label} ${x.value}${block.unit ?? ''}`)
    case 'lanes': return block.rows.map((row) => [row.title, row.note, row.stages.map((s) => `${s.label}（${LANE_LABEL[s.status]}）`).join(' · ')].filter(Boolean).join(' · '))
    case 'entity': return [[block.snapshot.title, block.snapshot.status, block.snapshot.summary].filter(Boolean).join(' · ')]
    case 'checklist': return block.items.map((x) => `- [${x.done ? 'x' : ' '}] ${x.label}`)
    case 'table': return [block.columns.map((c) => c.label).join(' | '), ...block.rows.map((r) => block.columns.map((c) => r[c.key] ?? '').join(' | '))]
    case 'timeline': return block.items.map((x) => [x.at, x.title, x.detail].filter(Boolean).join(' · '))
    case 'callout': return [block.title, block.body ?? '']
    default: return []
  }
}

export function replyText(m: StewardMessage): string {
  if (m.role !== 'steward') return m.text.trim()
  const text = m.citations?.length ? stripCitations(stripTrailingCitationBlock(m.text)) : m.text
  const blocks = (m.blocks ?? []).map((b) => {
    const lines = blockLines(b)
    if (!lines.length) return ''
    return ['title' in b && b.type !== 'callout' ? b.title : '', ...lines].filter(Boolean).join('\n')
  }).filter(Boolean)
  return [text.trim(), ...blocks].filter(Boolean).join('\n\n')
}
