import { ChevronRight, Hourglass } from 'lucide-react'
import type { DispatchCandidate, DispatchDecision, DispatchWait } from '@meshonal/core'
import { explainDecision } from '@meshonal/core/dispatch'
import { fmtDuration, fmtUpcoming } from '../lib/format'
import { harnessDisplayName } from '../lib/harness-name'
import './dispatch-reason.css'

const nameOf = (harness: string, model?: string) => [harnessDisplayName(harness), model].filter(Boolean).join(' · ')

/** 为什么派给它，一句话（docs/design/49 §2）。 */
export const dispatchReason = (decision: DispatchDecision): string => explainDecision(decision, nameOf)

/** 在等名额还是等恢复，等到什么时候。 */
export function waitText({ kind, reason, until }: DispatchWait): string {
  return kind === 'slot' ? `排队等名额：${reason}` : `等恢复：${reason}${until ? `，${fmtUpcoming(until)} 自动继续` : ''}`
}

function Candidate({ c, chosen }: { c: DispatchCandidate; chosen: boolean }) {
  return (
    <li data-state={chosen ? 'chosen' : c.excluded ? 'out' : undefined}>
      <span className="dpr-name">{nameOf(c.harness, c.model)}</span>
      <span className="dpr-score num">{chosen ? '选它' : c.excluded ? '没用' : ''}{c.score !== undefined && !c.excluded ? ` ${Math.round(c.score)} 分` : ''}</span>
      <span className="dpr-why">{c.excluded ?? c.factors?.map((f) => f.detail).join('，') ?? '按配置的顺序'}</span>
    </li>
  )
}

/** 一句话理由；点开看每个候选的分数和没用它的原因。 */
export function DispatchReason({ decision }: { decision: DispatchDecision }) {
  const { candidates, position, waitedMs } = decision
  const line = [dispatchReason(decision), waitedMs && `等了 ${fmtDuration(waitedMs)}`].filter(Boolean).join('，')
  if (candidates.length < 2) return <p className="dpr-line">{line}</p>
  return (
    <details className="dpr">
      <summary><ChevronRight aria-hidden />{line}</summary>
      <ol>{candidates.map((c) => <Candidate key={c.position} c={c} chosen={c.position === position} />)}</ol>
    </details>
  )
}

/** 节点已经就绪、但还没开始干活。 */
export function DispatchWaitNote({ waiting }: { waiting: DispatchWait }) {
  return (
    <p className="dpr-wait" role="status">
      <Hourglass aria-hidden />
      <span>{waitText(waiting)}<span className="faint num">（已等 {fmtDuration(Math.max(0, Date.now() - Date.parse(waiting.since)))}）</span></span>
    </p>
  )
}
