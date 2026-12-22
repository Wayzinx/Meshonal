import { finishAttempt, handoffFailure, prepareAttempt, type HandoffAttempt } from './handoff-attempt'
import { handoffIdentity } from './use-handoffs'
import { HandoffFiles } from './handoff-files-view'
import { fileBytes, fileProblem, type HandoffFile } from './handoff-files'
import { useMemo, useRef, useState, useEffect } from 'react'
import type { StewardMessage, StewardRuntime, StewardThread } from '@meshonal/core'
import { useSource } from '../../api'
import { useStewardName } from '../../lib/steward-name'
import { Dialog, Segmented } from '../ui'
import { TalkPicker } from './talk-picker'
import { RuntimePicker } from './runtime-picker'
import { devicePath, dirMode, DIR_MODE_LABEL } from './talk'
import { continuationBlocker, continuationTarget, handoffContext, type ContextRange } from './handoff'
import type { ThreadViewProps } from './thread-view'

interface Props {
  anchor: StewardMessage
  messages: StewardMessage[]
  original?: StewardRuntime
  talk: NonNullable<ThreadViewProps['talk']>
  onContinue: (thread: StewardThread) => Promise<void>
  onClose: () => void
}

export function ContinueThreadDialog({ anchor, messages, original, talk, onContinue, onClose }: Props) {
  const ds = useSource()
  const attempt = useRef<HandoffAttempt>(undefined)
  const name = useStewardName()
  const [runtime, setRuntime] = useState(original)
  const [range, setRange] = useState<ContextRange>('turn')
  const [edits, setEdits] = useState<Partial<Record<ContextRange, string>>>({})
  const [files, setFiles] = useState<HandoffFile[]>([])
  const [reading, setReading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [allowWrite, setAllowWrite] = useState(false)
  const interrupted = anchor.status === 'error' || anchor.status === 'stopped'
  const [checked, setChecked] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const context = useMemo(() => handoffContext(messages, anchor, range), [messages, anchor, range])
  const text = edits[range] ?? (context.text ? `续接 · ${context.text}\n\n请先核实当前进度再继续，避免重复操作。` : '')
  const blocker = continuationBlocker(runtime, talk.devices)
  const writes = !!runtime?.device && !runtime.readOnly
  const tooLong = !!runtime?.device && fileBytes(text.trim()) > 60 * 1024
  const ready = (!interrupted || checked) && !tooLong && !reading && !fileProblem(files, false) && !busy && !blocker && !!text.trim() && (!writes || allowWrite) && !ds.mock
  const send = async () => {
    if (!ready) return
    setBusy(true)
    setError('')
    try {
      const body = { text: text.trim(), runtime, attachments: files.length ? files : undefined }
      const payload = JSON.stringify(body)
      const user = handoffIdentity()
      attempt.current = await prepareAttempt([user, 'continue-thread', anchor.threadId, anchor.id], payload, attempt.current)
      if (user !== handoffIdentity() || !alive.current) return
      const result = await ds.createStewardThread(body, attempt.current.key)
      if (alive.current) await onContinue(result.thread)
      finishAttempt(attempt.current)
    } catch (e) {
      const failure = handoffFailure(e, attempt.current)
      attempt.current = failure.request
      setError(failure.message)
      setBusy(false)
    }
  }

  return (
    <Dialog open size="lg" title="带上下文继续" onClose={() => !busy && onClose()} dismissible={!busy && !files.length && !Object.keys(edits).length}
      description="只发送核对过的文字和你添加的文件。原会话和运行中的任务保留在原环境。"
      footer={<>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={!ready}>{busy ? '发送中…' : '发送并新建会话'}</button>
      </>}>
      <div className="ov-form stw-handoff" inert={busy}>
        <div className="ov-field">
          <span className="ov-field-label">交给谁</span>
          <div className="stw-handoff-target">
            <TalkPicker value={runtime} devices={talk.devices ?? []} stewardName={name} onManage={talk.onManage} onOpen={talk.onOpen}
              onChange={(next) => { setRuntime(continuationTarget(next, runtime)); setAllowWrite(false) }} />
            {!runtime?.device && <RuntimePicker value={runtime} onChange={(next) => setRuntime(next ?? undefined)} />}
          </div>
          {runtime?.device && !blocker && <span className="ov-field-hint">{devicePath(runtime, talk.devices ?? [])} · {DIR_MODE_LABEL[dirMode(runtime)] ?? '直接修改'}</span>}
          {blocker && <p className="stw-submit-error" role="alert">{blocker}，请选择其他目标。</p>}
          {writes && !blocker && <label className="stw-confirm"><input type="checkbox" checked={allowWrite} onChange={(e) => setAllowWrite(e.target.checked)} />允许 Agent 在{runtime?.workspace === 'worktree' ? '新的独立工作区' : '所选目录'}修改文件和执行命令</label>}
        </div>
        <div className="ov-field">
          <Segmented<ContextRange> size="sm" ariaLabel="带入哪些内容" value={range} onChange={setRange} options={[
            ...(!anchor.status || anchor.status === 'done' ? [{ value: 'reply' as const, label: '仅回复' }] : []),
            { value: 'turn', label: '本轮' }, { value: 'recent', label: '最近 3 轮' },
          ]} />
          {interrupted && <span className="ov-field-hint">已跳过中断的回复。原任务可能已部分执行，请核对原设备或运行记录。</span>}
          {context.trimmed && <span role="status" className="ov-field-hint">内容较长，已截去前文。请核对下方文字。</span>}
        </div>
        <label className="ov-field">
          <span className="ov-field-label">将发送的文字<span className="ov-field-hint">可编辑，请移除敏感信息</span></span>
          <textarea className="textarea stw-submit-text" rows={9} maxLength={100000} value={text}
            onChange={(e) => setEdits({ ...edits, [range]: e.target.value })} />
        </label>
        {tooLong && <p role="alert" className="stw-submit-error">文字超过设备可接收的 60 KiB，请缩短或改用附件。</p>}
        <HandoffFiles source={original?.device ? anchor : undefined} files={files} onChange={setFiles} onPending={setReading} />
        {interrupted && <label className="stw-confirm"><input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />已核对原任务，确认可以继续</label>}
        {ds.mock && <p className="ov-field-hint">当前为只读演示，连接自己的 Hub 后可以发送。</p>}
        {error && <p className="stw-submit-error" role="alert">{error}</p>}
      </div>
    </Dialog>
  )
}
