import { useEffect, useMemo, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import type { RequirementDetailWithGoal } from '@meshonal/core'
import { invalidate, useSource } from '../../api'
import { Dialog, SelectMenu, SuggestInput, toast } from '../../components/ui'
import { fmtRelative } from '../../lib/format'
import { ARTIFACT_KIND } from '../../lib/status'
import { criterionRows, evidenceOptions, evidenceVersion, type CriterionRow } from './acceptance'

/** 提交中的防重、报错留在框里：两个弹窗共用。目标被别人改过（409）时先重新取数，再让人确认。 */
function useSubmit(onChanged: () => void, onClose: () => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const submit = async (call: () => Promise<unknown>, done: string) => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      await call()
      onClose()
      invalidate()
      toast(done, { tone: 'success' })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
      onChanged()
    }
  }
  return { busy, error, setError, submit }
}

/** 登记证据：选一个产物的某一版，证明这条标准做到了。标准里点名的文件和最终版排在最前。 */
export function EvidenceDialog({ target, r, onClose, onChanged }: { target?: { row: CriterionRow; path?: string }; r: RequirementDetailWithGoal; onClose: () => void; onChanged: () => void }) {
  const ds = useSource()
  const { busy, error, setError, submit } = useSubmit(onChanged, onClose)
  const [path, setPath] = useState('')
  const [picked, setPicked] = useState<number>()
  const [note, setNote] = useState('')
  useEffect(() => {
    if (!target) return
    setPath(target.path ?? '')
    setPicked(undefined)
    setNote('')
    setError(undefined)
  }, [target, setError])
  const options = useMemo(() => (target ? evidenceOptions(target.row.text, r.artifacts) : []), [target, r.artifacts])
  const artifact = options.find((item) => item.path === path.trim())
  const version = picked ?? (artifact && evidenceVersion(artifact))
  const versions = artifact?.versions.filter((item) => item.sha256).reverse() ?? []
  const save = () => {
    if (!target || !artifact || !version) return
    void submit(() => ds.addGoalEvidence(r.id, {
      criterionId: target.row.id, path: artifact.path, version,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(r.goal.version ? { expectedVersion: r.goal.version } : {}),
    }), `已给 ${target.row.id} 登记证据`)
  }
  return (
    <Dialog open={Boolean(target)} onClose={onClose} title={`给 ${target?.row.id ?? ''} 登记证据`} description={target?.row.text} dismissible={!busy}
      footer={<>
        {error && <span className="ov-error" role="alert">{error}</span>}
        <button type="button" className="btn btn-sm" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-sm btn-primary" disabled={!artifact || busy} onClick={save}>{busy ? '登记中' : '登记证据'}</button>
      </>}>
      <form className="ov-form" onSubmit={(e) => { e.preventDefault(); save() }}>
        <label className="ov-field">
          <span className="ov-field-label">产物 <span className="ov-req">必填</span></span>
          <SuggestInput className="input mono" value={path} data-autofocus placeholder="输入文件名筛选" onChange={(next) => (setPath(next), setPicked(undefined))}
            suggestions={options.map((item) => ({ value: item.path, label: item.final ? '最终版' : ARTIFACT_KIND[item.kind] }))} />
          {path.trim() && !artifact && <span className="acc-hint">没有这个产物，请从列表里选</span>}
        </label>
        {artifact && versions.length > 1 && (
          <div className="ov-field">
            <span className="ov-field-label">版本</span>
            <SelectMenu ariaLabel="证据版本" value={String(version)} onChange={(next) => setPicked(Number(next))}
              options={versions.map((item) => ({ value: String(item.version), label: `v${item.version}${artifact.final?.version === item.version ? ' 最终版' : ''}`, description: fmtRelative(item.createdAt) }))} />
          </div>
        )}
        <label className="ov-field">
          <span className="ov-field-label">说明 <span className="ov-field-hint">可不填</span></span>
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：第 3 节的对照表" />
        </label>
      </form>
    </Dialog>
  )
}

interface Draft { key: number; id?: string; text: string; required: boolean }
const blank = (key: number): Draft => ({ key, text: '', required: true })

/** 编辑目标和验收标准。改了文字的那一条，已登记的证据会作废；改目标会作废全部证据（core 的 updateGoal 规则）。 */
export function CriteriaDialog({ open, r, onClose, onChanged }: { open: boolean; r: RequirementDetailWithGoal; onClose: () => void; onChanged: () => void }) {
  const ds = useSource()
  const { busy, error, setError, submit } = useSubmit(onChanged, onClose)
  const [objective, setObjective] = useState('')
  const [rows, setRows] = useState<Draft[]>([])
  const saved = criterionRows(r.goal)
  useEffect(() => {
    if (!open) return
    setObjective(r.goal.objective)
    setRows(saved.length ? saved.map((item, key) => ({ key, id: item.id, text: item.text, required: item.required })) : [blank(0)])
    setError(undefined)
    // 只在打开时取一次：编辑途中后台刷新数据不能冲掉正在写的内容
  }, [open])
  const filled = rows.filter((row) => row.text.trim())
  const patch = (key: number, next: Partial<Draft>) => setRows((list) => list.map((row) => (row.key === key ? { ...row, ...next } : row)))
  const lost = saved.filter((item) => item.evidence.length && (objective.trim() !== r.goal.objective || rows.find((row) => row.id === item.id)?.text.trim() !== item.text)).map((item) => item.id)
  const save = () => void submit(() => ds.updateGoal(r.id, {
    objective: objective.trim(),
    criteria: filled.map(({ id, text, required }) => ({ ...(id ? { id } : {}), text: text.trim(), required })),
    expectedVersion: r.goal.version,
  }), '已更新验收标准')
  const why = !objective.trim() ? '目标不能为空' : !filled.length ? '至少写一条标准' : !filled.some((row) => row.required) ? '至少有一条必须满足' : undefined
  return (
    <Dialog open={open} onClose={onClose} title="验收标准" description="每条写一个能核对的结果。Agent 按它干活，你也按它验收。" dismissible={!busy}
      footer={<>
        {error ? <span className="ov-error" role="alert">{error}</span> : lost.length > 0 && <span className="acc-lost">{lost.join('、')} 已登记的证据会作废</span>}
        <button type="button" className="btn btn-sm" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy || Boolean(why)} title={why} onClick={save}>{busy ? '保存中' : '保存'}</button>
      </>}>
      <div className="ov-form">
        <label className="ov-field">
          <span className="ov-field-label">目标</span>
          <textarea className="textarea" rows={2} value={objective} onChange={(e) => setObjective(e.target.value)} />
        </label>
        <div className="ov-field">
          <span className="ov-field-label">标准 <span className="ov-field-hint">不勾"必须"的只作参考，不影响验收</span></span>
          <ol className="acc-edit">
            {rows.map((row, index) => (
              <li key={row.key}>
                <textarea className="textarea" rows={2} value={row.text} aria-label={`第 ${index + 1} 条标准`} data-autofocus={index === 0 || undefined} onChange={(e) => patch(row.key, { text: e.target.value })} placeholder="例如：导出 1 万行不超过 10 秒" />
                <label className="acc-must"><input type="checkbox" checked={row.required} onChange={(e) => patch(row.key, { required: e.target.checked })} />必须</label>
                <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`删除第 ${index + 1} 条`} disabled={rows.length === 1} onClick={() => setRows((list) => list.filter((item) => item.key !== row.key))}><Trash2 /></button>
              </li>
            ))}
          </ol>
          <button type="button" className="btn btn-sm acc-add" onClick={() => setRows((list) => [...list, blank(Math.max(...list.map((row) => row.key)) + 1)])}><Plus />加一条</button>
        </div>
      </div>
    </Dialog>
  )
}
