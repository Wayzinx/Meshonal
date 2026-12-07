import { useEffect, useId, useState, type FormEvent } from 'react'
import { useAsync, useSource } from '../../api'
import { navigate } from '../../lib/router'
import { lastSpaceId, spacePath } from '../../lib/space'
import { Dialog, EmptyState, ErrorState, SelectMenu, Skeleton, toast } from '../ui'
import { retitleGoal } from './talk'
import './talk.css'

export interface SubmitDraft {
  title: string
  description: string
}

/**
 * 提交到空间（docs/design/46 §4）：把设备会话里的一条回复交给团队，在选的空间里建一条需求草稿。
 * 用你在那个空间里的身份建，所以记在你名下、受那个空间的权限约束；不自动启动，启动留给需求页。
 */
export function SubmitToSpaceDialog({ draft, onClose }: { draft: SubmitDraft | undefined; onClose: () => void }) {
  const ds = useSource()
  const formId = useId()
  const spaces = useAsync((s) => (draft ? s.spaces() : Promise.resolve([])), [!!draft])
  const [space, setSpace] = useState<string>()
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!draft) return
    setTitle(draft.title)
    setText(draft.description)
    setError('')
  }, [draft])
  // 缺省是上次进过的空间
  useEffect(() => {
    const list = spaces.data ?? []
    if (!list.length || list.some((s) => s.id === space)) return
    const last = lastSpaceId()
    setSpace(list.find((s) => s.id === last)?.id ?? list[0]!.id)
  }, [spaces.data, space])

  const chosen = spaces.data?.find((s) => s.id === space)
  const ready = !!chosen && !!title.trim() && !busy
  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!ready) return
    setBusy(true)
    setError('')
    try {
      const { requirement } = await ds.forSpace(chosen.id).createRequirement({ title: title.trim(), description: text.trim() || undefined, start: false, reason: '从管家的设备会话提交' })
      onClose()
      toast(`已提交到 ${chosen.name}`, {
        body: `${requirement.id} ${requirement.title} · 草稿，还没启动`,
        action: { label: '打开', onClick: () => navigate(spacePath(chosen.id, `/req/${encodeURIComponent(requirement.id)}`)) },
      })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const retitle = (next: string) => {
    setText((body) => retitleGoal(body, title, next))
    setTitle(next)
  }
  const edited = !!draft && (title !== draft.title || text !== draft.description)
  return (
    <Dialog
      open={!!draft}
      onClose={() => !busy && onClose()}
      dismissible={!edited && !busy}
      size="lg"
      title="提交到空间"
      description="在空间里建一条需求草稿，记在你名下；不会自动启动。"
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={!ready}>
            提交
          </button>
        </>
      }
    >
      <form id={formId} className="ov-form" onSubmit={(e) => void submit(e)}>
        <div className="ov-field">
          <span className="ov-field-label">空间</span>
          {spaces.error ? (
            <ErrorState error={spaces.error} onRetry={spaces.reload} compact />
          ) : spaces.loading ? (
            <Skeleton h={32} r={6} />
          ) : spaces.data?.length ? (
            <SelectMenu value={space} onChange={setSpace} ariaLabel="空间" fullWidth options={spaces.data.map((s) => ({ value: s.id, label: s.name, description: s.description }))} />
          ) : (
            <EmptyState compact title="还没有空间" body="先建一个空间，或请空间的 Owner 邀请你。" />
          )}
        </div>
        <label className="ov-field">
          <span className="ov-field-label">标题</span>
          <input className="input" value={title} onChange={(e) => retitle(e.target.value)} maxLength={120} required data-autofocus />
        </label>
        <label className="ov-field">
          <span className="ov-field-label">
            内容<span className="ov-field-hint">写进需求的 PRD，提交前可以删改</span>
          </span>
          <textarea className="textarea stw-submit-text" rows={12} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        {error && (
          <p role="alert" className="stw-submit-error">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}
