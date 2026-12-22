import { Activity } from 'lucide-react'
import type { HarnessInfo, SchedulingEntry, SchedulingView } from '@meshonal/core'
import type { AsyncState } from '../../../api'
import { harnessNameOf } from '../../../components/harness-chip'
import { ErrorState, StatusDot } from '../../../components/ui'
import { fmtDuration, fmtUpcoming } from '../../../lib/format'
import { Link } from '../../../lib/router'
import { SettingsCard } from '../layout.js'

const since = (at: string) => fmtDuration(Math.max(0, Date.now() - Date.parse(at)))

function What({ item }: { item: SchedulingEntry }) {
  if (!item.runId) return <span className="sch-live-what truncate">{item.title}</span>
  return <Link className="sch-live-what truncate" to={`/run/${encodeURIComponent(item.runId)}${item.nodeId ? `?node=${encodeURIComponent(item.nodeId)}` : ''}`}>{item.title}</Link>
}

/** 此刻在跑、在排队、暂时用不了的；什么都没有时只留一行。 */
export function LiveCard({ q, harnesses }: { q: AsyncState<SchedulingView>; harnesses?: HarnessInfo[] }) {
  if (q.error && !q.data) return <div className="card"><ErrorState error={q.error} onRetry={q.reload} compact /></div>
  if (!q.data) return null
  const { space, active, waiting, harnesses: rows } = q.data
  const nameOf = (id: string) => harnessNameOf(id, harnesses)
  const cooling = rows.flatMap(({ harness, cooling: c }) => (c ? [{ harness, ...c }] : []))
  const busy = active.length + waiting.length + cooling.length > 0
  return (
    <SettingsCard
      title="此刻"
      icon={Activity}
      padded={false}
      badge={<span className="faint num">{space.active} / {space.limit} 在跑{waiting.length ? `，${waiting.length} 个在排队` : ''}{cooling.length ? `，${cooling.length} 个执行器暂时用不了` : ''}</span>}
    >
      {busy && (
        <ul className="sch-live">
          {active.map((x, i) => (
            <li key={`a${i}`}><StatusDot tone="running" pulse /><What item={x} /><span className="sch-live-who">{nameOf(x.harness)}</span><span className="faint num">已跑 {since(x.since)}</span></li>
          ))}
          {waiting.map((x, i) => (
            <li key={`w${i}`}><StatusDot tone="waiting" /><What item={x} /><span className="sch-live-who">{x.reason}</span><span className="faint num">已等 {since(x.since)}</span></li>
          ))}
          {cooling.map((c) => (
            <li key={`c${c.harness}`}><StatusDot tone="failed" /><span className="sch-live-what truncate">{nameOf(c.harness)}{c.model && <span className="faint mono"> {c.model}</span>}</span><span className="sch-live-who">{c.kind}</span><span className="faint num">{fmtUpcoming(c.until)} {c.vendorReset ? '恢复' : '再试'}</span></li>
          ))}
        </ul>
      )}
    </SettingsCard>
  )
}
