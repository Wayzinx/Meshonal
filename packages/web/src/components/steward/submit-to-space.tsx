import type { StewardMessage } from '@meshonal/core'
import { finishAttempt, handoffFailure, prepareAttempt, type HandoffAttempt } from './handoff-attempt'
import { handoffIdentity } from './use-handoffs'
import { HandoffFiles } from './handoff-files-view'
import { fileProblem, type HandoffFile } from './handoff-files'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { RequirementCreateResponse } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../../api'
import { Link } from '../../lib/router'
import { lastSpaceId, spacePath } from '../../lib/space'
import { Dialog, EmptyState, ErrorState, SelectMenu, Skeleton } from '../ui'
import { agentName, retitleGoal } from './talk'
import { spaceRequest } from './handoff'
import './talk.css'

export interface SubmitDraft {
  title: string
  description: string
}

interface Props {
  origin: StewardMessage
  device: boolean
  draft: SubmitDraft
  onClose: () => void
  onCreated: (space: string, requirement: string) => Promise<void>
}

export function SubmitToSpaceDialog({ draft, origin, device, onClose, onCreated }: Props) {
  const ds = useSource()
  const attempt = useRef<HandoffAttempt>(undefined)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const formId = useId()
  const spaces = useAsync((s) => s.spaces(), [])
  const [space, setSpace] = useState<string>()
  const [title, setTitle] = useState(draft.title)
  const [text, setText] = useState(draft.description)
  const [acceptance, setAcceptance] = useState('')
  const [workflow, setWorkflow] = useState('')
  const [confirmed, setConfirmed] = useState('')
  const [files, setFiles] = useState<HandoffFile[]>([])
  const [reading, setReading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ space: string; name: string; response: RequirementCreateResponse }>()
  useEffect(() => {
    const list = spaces.data ?? []
    if (!list.length || space) return
    setSpace(list.find((s) => s.id === lastSpaceId())?.id ?? list[0]!.id)
  }, [spaces.data, space])
  const chosen = spaces.data?.find((s) => s.id === space)
  const flows = useAsync((s) => chosen ? s.forSpace(chosen.id).workflows() : Promise.resolve([]), [chosen?.id])
  const flow = flows.data?.find((w) => w.id === workflow)
  const roles = useAsync(async (s) => {
    if (!flow || !chosen) return []
    const detail = await s.forSpace(chosen.id).space()
    return [...new Set(detail.agents.flatMap(({ harness }) => [harness, ...(harness?.fallback ?? [])])
      .filter((h) => h?.harness).map((h) => h.harness === 'mock' ? '模拟执行' : agentName(h.harness)))]
  }, [chosen?.id, flow?.id, flow?.rev])
  const approval = JSON.stringify([chosen?.id, flow?.id, flow?.rev, roles.data, roles.error?.message])
  const ready = !reading && !fileProblem(files, true) && !ds.mock && !spaces.error && !spaces.loading && !!chosen && !!title.trim() && !!text.trim() && (!workflow || (!!flow && !flows.error && !flows.loading && !roles.loading && confirmed === approval)) && !busy && !result
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!ready || !chosen) return
    setBusy(true)
    setError('')
    try {
      const body = spaceRequest(title, text, acceptance, flow?.id)
      if (files.length) body.attachments = files
      const payload = JSON.stringify([chosen.id, body])
      const user = handoffIdentity()
      attempt.current = await prepareAttempt([user, 'submit-to-space', origin.threadId, origin.id], payload, attempt.current)
      if (user !== handoffIdentity() || !alive.current) return
      const response = await ds.forSpace(chosen.id).createRequirement(body, attempt.current.key)
      await onCreated(chosen.id, response.requirement.id)
      finishAttempt(attempt.current)
      setResult({ space: chosen.id, name: chosen.name, response })
      invalidate()
    } catch (err) {
      const failure = handoffFailure(err, attempt.current)
      attempt.current = failure.request
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }

  if (result) {
    const { requirement, runId, startError } = result.response
    return (
      <Dialog open onClose={onClose} title={runId ? '需求已创建，流水线已启动' : startError ? '需求已创建，启动失败' : '已创建需求草稿'}
        description={`${result.name} · ${requirement.id}`}
        footer={<>
          <button type="button" className="btn" onClick={onClose}>留在对话</button>
          <Link className={runId ? 'btn' : 'btn btn-primary'} to={spacePath(result.space, `/req/${encodeURIComponent(requirement.id)}`)}>查看需求</Link>
          {runId && <Link className="btn btn-primary" to={spacePath(result.space, `/run/${encodeURIComponent(runId)}`)}>查看运行</Link>}
        </>}>
        <div className="ov-form stw-handoff">
          <strong>{requirement.title}</strong>
          {startError ? <p className="stw-submit-error" role="alert">{startError} 请从该需求重试，无需重新提交。</p>
            : <span className="ov-field-hint">{runId ? '可在运行页跟进每个节点的进度。' : '团队可在需求页继续讨论，确认后再启动流水线。'}</span>}
        </div>
      </Dialog>
    )
  }

  const edited = !!files.length || title !== draft.title || text !== draft.description || !!acceptance || !!workflow
  return (
    <Dialog open onClose={() => !busy && onClose()} dismissible={!edited && !busy} size="lg"
      title="提交到空间" description="空间成员可以看到以下内容。请移除敏感信息，只会共享下方内容和你选中的附件。"
      footer={<>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
        <button type="submit" form={formId} className="btn btn-primary" disabled={!ready}>
          {busy ? '提交中…' : workflow ? '创建并启动流水线' : '创建草稿'}
        </button>
      </>}>
      <form id={formId} className="ov-form stw-handoff" onSubmit={(e) => void submit(e)} inert={busy}>
        <div className="ov-field">
          <span className="ov-field-label">目标空间</span>
          {spaces.error ? <ErrorState error={spaces.error} onRetry={spaces.reload} compact />
            : spaces.loading ? <Skeleton h={32} r={6} />
            : spaces.data?.length ? <SelectMenu value={space} onChange={(id) => { setSpace(id); setWorkflow(''); setConfirmed(''); setError('') }}
              ariaLabel="目标空间" fullWidth options={spaces.data.map((s) => ({ value: s.id, label: s.name, description: s.description }))} />
            : <EmptyState compact title="还没有空间" body="先建一个空间，或请空间负责人邀请你。" />}
        </div>
        <label className="ov-field">
          <span className="ov-field-label">需求标题</span>
          <input className="input" value={title} onChange={(e) => { setText(retitleGoal(text, title, e.target.value)); setTitle(e.target.value) }} maxLength={120} required data-autofocus />
        </label>
        <label className="ov-field">
          <span className="ov-field-label">需求正文<span className="ov-field-hint">来自所选回复，可删改</span></span>
          <textarea className="textarea stw-submit-text" rows={7} value={text} required onChange={(e) => setText(e.target.value)} />
        </label>
        <label className="ov-field">
          <span className="ov-field-label">验收标准<span className="ov-field-hint">选填，追加到正文末尾</span></span>
          <textarea className="textarea" rows={2} placeholder="例如，切换设备后，原会话仍能打开。" value={acceptance} onChange={(e) => setAcceptance(e.target.value)} />
        </label>
        <HandoffFiles team source={device ? origin : undefined} files={files} onChange={setFiles} onPending={setReading} />
        {chosen && <div className="ov-field">
          <span className="ov-field-label">提交后</span>
          <SelectMenu value={workflow} onChange={(id) => { setWorkflow(id); setConfirmed('') }} ariaLabel="提交后" fullWidth options={[
            { value: '', label: '保留草稿，先和团队讨论' },
            ...(flows.data ?? []).map((w) => ({ value: w.id, label: `启动 · ${w.title || w.id}`, description: `${w.id} · ${w.nodes} 个节点` })),
          ]} />
          {flows.error ? <ErrorState error={flows.error} onRetry={flows.reload} compact />
            : flows.loading ? <span role="status" aria-label="读取流水线"><Skeleton w="52%" h={14} /></span>
            : !flows.data?.length ? <span className="ov-field-hint">空间里还没有流水线，可先创建草稿。</span>
            : !flow && workflow ? <p role="alert" className="stw-submit-error">所选流水线已不可用，请重新选择或先存草稿。</p>
            : flow && (roles.loading ? <span role="status" aria-label="读取空间执行配置"><Skeleton w="62%" h={14} /></span> : <>
              <span className="ov-field-hint">{roles.data?.length ? `空间角色及备用 Agent 包括 ${roles.data.join('、')}。节点可单独指定其他 Agent。` : '未能确定空间角色使用的 Agent，请先核对流水线配置。'}</span>
              <label className="stw-confirm">
                <input type="checkbox" checked={confirmed === approval} onChange={(e) => setConfirmed(e.target.checked ? approval : '')} />
                确认在「{chosen.name}」立即执行，可能修改文件或消耗模型额度
              </label>
            </>)}
        </div>}
        {ds.mock && <span className="ov-field-hint">当前为只读演示，连接自己的 Hub 后可以创建需求。</span>}
        {error && <p role="alert" className="stw-submit-error">{error}</p>}
      </form>
    </Dialog>
  )
}
