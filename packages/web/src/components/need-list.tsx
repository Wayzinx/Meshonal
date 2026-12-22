import type { CSSProperties, ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import type { NeedItem } from '@meshonal/core'
import { fmtDateTime, fmtRelative, summaryLine } from '../lib/format'
import { Link } from '../lib/router'
import { toneSoftVar, toneVar, type Tone } from '../lib/status'
import { NEED_KIND } from './need-kind'
import { useFlashRows, useStagger } from './ui'
import './need-list.css'

const toneOf = (need: NeedItem): Tone => (need.kind === 'risk' && need.level === 'high' ? 'failed' : NEED_KIND[need.kind].tone)

/** 待办清单里的一行：是什么事、挂在哪个需求、去哪处理。整行是一个链接，children 放行尾的附加操作。 */
export function NeedRow({ need, className, style, showRequirement = true, children }: { need: NeedItem; className?: string; style?: CSSProperties; showRequirement?: boolean; children?: ReactNode }) {
  const { label, icon: Icon } = NEED_KIND[need.kind]
  const tone = toneOf(need)
  // 已经按需求归好组时，标题就是需求名的事项改用类别当标题，不把组名再念一遍
  const titled = showRequirement || need.requirementTitle !== need.title
  const title = titled ? summaryLine(need.title, 120) : label
  const from = showRequirement && need.requirementTitle && need.requirementTitle !== need.title ? need.requirementTitle : undefined
  const detail = [from, need.detail && summaryLine(need.detail, 160)].filter(Boolean).join(' · ')
  return (
    <li className={`need-item${className ? ` ${className}` : ''}`} style={style}>
      <Link to={need.href} className="need" data-kind={need.kind} style={{ '--tone': toneVar(tone), '--tone-soft': toneSoftVar(tone) } as CSSProperties}>
        <span className="need-icon" title={label}>
          <Icon aria-hidden />
        </span>
        <span className="need-main">
          <span className="need-title truncate" title={title}>{title}</span>
          <span className="need-detail truncate" title={detail || undefined}>
            {titled && <span className="need-kind">{label}</span>}
            {titled && detail && ' · '}
            {detail}
          </span>
        </span>
        <span className="need-time num" title={fmtDateTime(need.at)}>{fmtRelative(need.at)}</span>
        <span className="need-action">
          {need.action}
          <ArrowRight aria-hidden />
        </span>
      </Link>
      {children}
    </li>
  )
}

export function NeedList({ needs, showRequirement, label = '待办' }: { needs: NeedItem[]; showRequirement?: boolean; label?: string }) {
  const st = useStagger(Math.min(needs.length, 10))
  const flash = useFlashRows(needs.map((need) => need.key))
  return (
    <ul className="need-list" aria-label={label}>
      {needs.map((need, i) => (
        <NeedRow key={need.key} need={need} showRequirement={showRequirement} className={`${st(i).className ?? ''} ${flash(need.key)}`} style={st(i).style} />
      ))}
    </ul>
  )
}
