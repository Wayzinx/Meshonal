import { useState } from 'react'
import { BadgeCheck, Undo2 } from 'lucide-react'
import type { RequirementDetailWithGoal } from '@meshonal/core'
import { invalidate, useMemberName, useSource } from '../../api'
import { ReasonDialog, toast } from '../../components/ui'
import { fmtDateTime, fmtRelative } from '../../lib/format'
import { acceptBlocker, type CriterionRow } from './acceptance'

/** 接受交付：只有人能点。缺证据的项要逐条由自己担保，担保或准出不通过时必须写原因，都会留在验收记录里。 */
export function AcceptCard({ r, missing, onChanged }: { r: RequirementDetailWithGoal; missing: CriterionRow[]; onChanged: () => void }) {
  const ds = useSource()
  const [waived, setWaived] = useState<string[]>([])
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const { goal, outcome } = r
  if (outcome.acceptance.status === 'accepted') return <Accepted r={r} onChanged={onChanged} />
  if (r.status === 'archived') return null
  const releaseBlocked = outcome.release?.verdict === 'blocked'
  const why = goal.blocker ? `目标被标为阻塞：${goal.blocker}` : acceptBlocker({ missing, waived, note, releaseBlocked })
  const mustExplain = waived.length > 0 || releaseBlocked

  const accept = async () => {
    setBusy(true)
    try {
      const next = await ds.acceptGoal(r.id, { expectedVersion: goal.version, ...(waived.length ? { waive: waived } : {}), ...(note.trim() ? { note: note.trim() } : {}) })
      onChanged()
      invalidate()
      toast(`已接受 ${r.id} 的交付`, { tone: 'success', undo: () => ds.reopenGoal(r.id, next.version).then(() => (onChanged(), invalidate())) })
    } catch (e) {
      toast('没能接受交付', { tone: 'failed', body: (e as Error).message })
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card acc-card">
      <h3 className="card-title">接受交付</h3>
      {outcome.flow !== 'finished' && <p className="acc-reason">主流程还没跑完。现在接受，需求会直接记为已交付。</p>}
      {missing.length > 0 && (
        <fieldset className="acc-waive">
          <legend>没有证据的项，逐条确认由你担保</legend>
          {missing.map((row) => (
            <label key={row.id}>
              <input type="checkbox" checked={waived.includes(row.id)} onChange={(e) => setWaived((list) => e.target.checked ? [...list, row.id] : list.filter((id) => id !== row.id))} />
              <span className="mono">{row.id}</span>
              <span className="truncate" title={row.text}>{row.text}</span>
            </label>
          ))}
        </fieldset>
      )}
      <label className="ov-field">
        <span className="ov-field-label">说明 {mustExplain ? <span className="ov-req">必填</span> : <span className="ov-field-hint">可不填</span>}</span>
        <textarea className="textarea" rows={3} value={note} onChange={(e) => setNote(e.target.value)}
          placeholder={releaseBlocked ? '准出结论是不准出，为什么仍然接受' : '在哪里看过、还有什么遗留'} />
      </label>
      <button type="button" className="btn btn-primary" disabled={busy || Boolean(why)} onClick={() => void accept()}>
        <BadgeCheck />
        {busy ? '提交中' : '接受交付'}
      </button>
      {why && <p className="faint acc-source">{why}</p>}
    </section>
  )
}

function Accepted({ r, onChanged }: { r: RequirementDetailWithGoal; onChanged: () => void }) {
  const ds = useSource()
  const nameOf = useMemberName()
  const [open, setOpen] = useState(false)
  const { by, at, note, waived } = r.goal.acceptance!
  const reopen = async () => {
    await ds.reopenGoal(r.id, r.goal.version || undefined)
    onChanged()
    invalidate()
    toast(`已撤销 ${r.id} 的验收`)
  }
  return (
    <section className="card acc-card">
      <h3 className="card-title">已接受交付</h3>
      <p className="acc-reason"><b>{by.type === 'human' ? nameOf(by.id) : '系统'}</b> <span className="faint" title={fmtDateTime(at)}>{fmtRelative(at)}</span></p>
      {note && <p className="acc-reason">{note}</p>}
      {waived?.length ? <p className="acc-reason">由验收人担保：<span className="mono">{waived.join('、')}</span></p> : null}
      {r.status !== 'archived' && <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}><Undo2 />撤销验收</button>}
      <ReasonDialog open={open} onClose={() => setOpen(false)} title={`撤销 ${r.id} 的验收`} description="需求会回到待验收，已登记的证据保留。" confirmLabel="撤销验收" onSubmit={reopen} />
    </section>
  )
}
