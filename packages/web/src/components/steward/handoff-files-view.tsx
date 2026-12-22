import { useRef, useState } from 'react'
import { FileDiff, Paperclip, X } from 'lucide-react'
import type { StewardMessage } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { Skeleton } from '../ui'
import { fileBytes, fileProblem, inputBytes, readInputs, type HandoffFile } from './handoff-files'

interface Props {
  source?: StewardMessage
  team?: boolean
  files: HandoffFile[]
  onChange: (files: HandoffFile[]) => void
  onPending: (value: boolean) => void
}
const kb = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`

export function HandoffFiles({ source, team, files, onChange, onPending }: Props) {
  const ds = useSource()
  const chooser = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const hasReceipt = !!source && !!ds.deviceTurnReceipt && !ds.mock
  const receipt = useAsync(async (s) => hasReceipt ? s.deviceTurnReceipt!(source!.threadId, source!.id) : undefined, [source?.id, hasReceipt])
  const info = receipt.data
  const invalid = fileProblem(files, !!team)
  const patchName = 'agent-changes.patch'
  const add = async (read: () => Promise<HandoffFile[]>) => {
    if (busy) return
    setBusy(true)
    onPending(true)
    setError('')
    try {
      const incoming = await read()
      onChange([...files, ...incoming])
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
      onPending(false)
    }
  }
  const addPatch = () => add(async () => {
    const result = await ds.deviceTurnReceipt!(source!.threadId, source!.id, true)
    if (!result.patch || result.status !== 'succeeded') throw new Error('此轮没有可读取的补丁，请检查原设备')
    return [{ name: patchName, content: result.patch }]
  })
  return (
    <section className="ov-field stw-transfer" aria-label="交接附件">
      {hasReceipt && (receipt.loading && !info ? <Skeleton w="56%" h={14} /> : (
        <div className="stw-receipt" role="status">
          {receipt.error ? <>未能查询原设备回执 <button className="btn btn-sm" type="button" onClick={receipt.reload}>重新核对</button></>
            : info?.status === 'queued' || info?.status === 'running' ? <>原任务仍在{info.status === 'running' ? '执行' : '排队'}，请先核对进度。<button className="btn btn-sm" type="button" onClick={receipt.reload}>刷新</button></>
            : info?.status === 'failed' ? '原任务未正常结束，请检查原设备上是否已有部分改动。'
            : info?.status === 'succeeded' ? <>原设备已回传结果。{info.workspace === 'worktree'
              ? `独立工作区有 ${info.changedFiles?.length ?? 0} 个文件变动，尚未自动合并。`
              : '原目录的文件仍在原设备上。'}</>
            : '没有可核对的设备回执，请确认之前的操作是否已执行。'}
          {!!info?.changedFiles?.length && <details><summary>查看改动文件</summary>
            <ul>{info.changedFiles.map((path, i) => <li key={i}><code>{path}</code></li>)}</ul>
          </details>}
        </div>
      ))}
      <div className="stw-transfer-tools">
        <input hidden aria-label="选择交接文件" type="file" multiple ref={chooser} onChange={(event) => {
          const selected = Array.from(event.target.files ?? [])
          event.target.value = ''
          if (selected.length) void add(() => readInputs(selected, files))
        }} />
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => chooser.current?.click()}><Paperclip aria-hidden />添加文本文件</button>
        {!!info?.patchBytes && !files.some((file) => file.name === patchName) && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void addPatch()}><FileDiff aria-hidden />预览并附上补丁 · {kb(info.patchBytes)}</button>
        )}
        <span className="ov-field-hint num">{files.length ? kb(inputBytes(files)) + ' / ' : '合计最多 '}256 KiB</span>
      </div>
      {files.length > 0 && <span className="ov-field-hint">{team ? '附件会保存到需求的 inputs 目录，空间成员可见。' : '附件交给目标 Agent 阅读。补丁不会自动应用。'}请核对内容并移除敏感信息。</span>}
      {files.map((file, i) => {
        const edit = (patch: Partial<HandoffFile>) => onChange(files.map((v, j) => i === j ? { ...v, ...patch } : v))
        return <div className="stw-transfer-file" key={i}>
          <div className="stw-transfer-tools">
            <input className="input" aria-label={`附件 ${i + 1} 的名称`} disabled={busy} value={file.name} onChange={(e) => edit({ name: e.target.value })} />
            <span className="num">{kb(fileBytes(file.content))}</span>
            <button type="button" className="btn btn-sm btn-icon" disabled={busy} aria-label={`移除 ${file.name}`} onClick={() => onChange(files.filter((_, j) => i !== j))}><X /></button>
          </div>
          <textarea className="textarea mono" aria-label={`核对 ${file.name} 的内容`} rows={5} disabled={busy} spellCheck={false} value={file.content} onChange={(e) => edit({ content: e.target.value })} />
        </div>
      })}
      {(error || invalid) && <p role="alert" className="stw-submit-error">{error || invalid}</p>}
    </section>
  )
}
