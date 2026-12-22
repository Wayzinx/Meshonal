import { Radar, TriangleAlert } from 'lucide-react'
import type { HumanResumeWhen, ResumeCheck } from '@meshonal/core'
import { fmtRelative } from '../lib/format'
import './resume-when.css'

const everyText = (every = '5m') => every.replace(/^([\d.]+)([mhd])$/, (_, n: string, unit: 'm' | 'h' | 'd') => `${n} ${{ m: '分钟', h: '小时', d: '天' }[unit]}`)

/** 等外部事件（docs/design/50 §6）：在自动查什么、上次查到什么。人随时可以先答。 */
export function ResumeWhenLine({ when, check, compact }: { when: HumanResumeWhen; check?: ResumeCheck; compact?: boolean }) {
  return (
    <div className={`rwhen${check?.error ? ' is-error' : ''}`}>
      {check?.error ? <TriangleAlert aria-hidden /> : <Radar aria-hidden />}
      <div>
        <span title={when.run}>每 {everyText(when.every)}自动查一次，满足后按「{when.answer}」继续；也可以现在就处理</span>
        {check ? (
          <span className="rwhen-last" title={check.at}>
            {fmtRelative(check.at)}{check.error ? '没查成' : '还没满足'}
            {check.message && `：${check.message}`}
          </span>
        ) : !compact && <code className="rwhen-run">{when.run}</code>}
      </div>
    </div>
  )
}
