import { useState, type CSSProperties } from 'react'
import { CircleAlert, CircleCheck, CircleDashed, FileCheck2, ListChecks, PencilLine } from 'lucide-react'
import type { ArtifactListItem, RequirementDetailWithGoal } from '@meshonal/core'
import { useMemberName } from '../../api'
import { EmptyState, SkeletonRows } from '../../components/ui'
import { fmtDateTime, fmtRelative } from '../../lib/format'
import { LinkedText } from '../../lib/linked-text'
import { Link } from '../../lib/router'
import { toneVar, type Tone } from '../../lib/status'
import { AcceptCard } from './acceptance-accept'
import { CriteriaDialog, EvidenceDialog } from './acceptance-dialogs'
import { ReleaseCard } from './acceptance-release'
import { criterionRows, evidenceVersion, missingRows, namedEvidence, proven, type CriterionRow } from './acceptance'
import './acceptance-tab.css'

/** 需求页 · 验收（docs/design/48 §2）：左边逐条对标准和证据，右边是准出结论和接受交付。 */
export function AcceptanceTab({ r, onChanged }: { r?: RequirementDetailWithGoal; onChanged: () => void }) {
  const [editing, setEditing] = useState(false)
  const [proving, setProving] = useState<{ row: CriterionRow; path?: string }>()
  if (!r) return <div className="card"><SkeletonRows rows={5} /></div>
  const rows = criterionRows(r.goal), missing = missingRows(rows)
  const accepted = r.outcome.acceptance.status === 'accepted'
  return (
    <div className="acc">
      <section className="card">
        <header className="card-head">
          <h3 className="card-title">验收标准</h3>
          {rows.length > 0 && <span className="faint num">{rows.length - missing.length}/{rows.length} 有效证据</span>}
          <span className="spacer" />
          {rows.length > 0 && !accepted && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>
              <PencilLine />
              编辑标准
            </button>
          )}
        </header>
        {rows.length ? (
          <>
            <p className="acc-goal"><span className="faint">目标</span><span><LinkedText>{r.goal.objective}</LinkedText></span></p>
            <ol className="acc-list">
              {rows.map((row) => <Criterion key={row.id} row={row} r={r} locked={accepted} onProve={(path) => setProving({ row, path })} />)}
            </ol>
            {r.goal.legacy && <p className="acc-foot faint">这些标准是从需求描述里解析的。登记证据、编辑或接受交付时会固定下来。</p>}
          </>
        ) : (
          <EmptyState compact icon={ListChecks} title="还没写验收标准" body="写清楚做到什么算完成，Agent 会按它干活，你也按它验收。"
            action={!accepted && <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing(true)}>写验收标准</button>}
            stewardAsk={accepted ? undefined : `帮我给 ${r.id} 起草验收标准`} stewardContext={[{ type: 'requirement', id: r.id, label: r.id }]} />
        )}
      </section>
      <aside className="acc-side">
        <ReleaseCard r={r} />
        <AcceptCard key={`${r.goal.version}-${accepted}`} r={r} missing={missing} onChanged={onChanged} />
      </aside>
      <CriteriaDialog open={editing} r={r} onClose={() => setEditing(false)} onChanged={onChanged} />
      <EvidenceDialog target={proving} r={r} onClose={() => setProving(undefined)} onChanged={onChanged} />
    </div>
  )
}

/** 一条标准先露出最近登记的两份证据，更早的点开再看。 */
const SHOWN_PROOFS = 2

const LOOK = { met: { icon: CircleCheck, tone: 'success' }, broken: { icon: CircleAlert, tone: 'failed' }, open: { icon: CircleDashed, tone: 'pending' } } as const satisfies Record<string, { icon: typeof CircleCheck; tone: Tone }>

function Criterion({ row, r, locked, onProve }: { row: CriterionRow; r: RequirementDetailWithGoal; locked: boolean; onProve: (path?: string) => void }) {
  const nameOf = useMemberName()
  const [all, setAll] = useState(false)
  const proofs = [...row.evidence].reverse()
  const waived = r.goal.acceptance?.waived?.includes(row.id)
  const look = LOOK[row.issue ? 'broken' : proven(row) ? 'met' : 'open']
  const named: ArtifactListItem[] = proven(row) || locked ? [] : namedEvidence(row.text, r.artifacts).slice(0, 2)
  return (
    <li className="acc-row">
      <look.icon className="acc-mark" aria-label={proven(row) ? '有证据' : row.issue ? '证据失效' : '缺证据'} style={{ '--tone': toneVar(look.tone) } as CSSProperties} />
      <div className="acc-body">
        <p className="acc-text">
          <span className="mono faint">{row.id}</span>
          <LinkedText>{row.text}</LinkedText>
          {!row.required && <span className="chip">可选</span>}
        </p>
        {row.issue && <p className="acc-issue">{row.issue}</p>}
        {(all ? proofs : proofs.slice(0, SHOWN_PROOFS)).map((item) => (
          <p key={`${item.path}@${item.version}-${item.runId ?? ''}`} className="acc-proof">
            <Link to={`/req/${encodeURIComponent(r.id)}?tab=artifacts&path=${encodeURIComponent(item.path)}&v=${item.version}`} className="mono">
              {item.path} v{item.version}
            </Link>
            <span className="faint" title={fmtDateTime(item.at)}>
              {item.by.type === 'human' ? nameOf(item.by.id) : item.by.type === 'agent' ? `${item.by.role} 登记` : '系统登记'} · {fmtRelative(item.at)}
            </span>
            {item.note && <span className="acc-note">{item.note}</span>}
          </p>
        ))}
        {proofs.length > SHOWN_PROOFS && (
          <button type="button" className="acc-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? '收起' : `更早的 ${proofs.length - SHOWN_PROOFS} 份`}</button>
        )}
        {waived && <p className="acc-proof faint">没有证据，由验收人担保</p>}
        {named.length > 0 && (
          <p className="acc-proof">
            <span className="faint">标准里点名了</span>
            {named.map((item) => (
              <button key={item.path} type="button" className="chip mono pressable" onClick={() => onProve(item.path)} title={`用 ${item.path} v${evidenceVersion(item)} 作证据`}>{item.path}</button>
            ))}
          </p>
        )}
      </div>
      {!locked && (
        <button type="button" className="btn btn-sm" onClick={() => onProve(named[0]?.path)}>
          <FileCheck2 />
          {proven(row) ? '补证据' : '登记证据'}
        </button>
      )}
    </li>
  )
}
