import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ArrowUp, ChevronRight, Folder, House, RefreshCw } from 'lucide-react'
import type { DeviceDir, UserDevice } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { SkeletonRows } from '../ui'
import { dirModes, type DirMode } from './talk'
import { WorkspaceModes } from './workspace-modes'

export function LocalFolderPicker({ device, initialPath, harness, initialMode, onBack, onApply, onRefresh }: {
  device: UserDevice
  initialPath: string
  harness?: string
  initialMode: DirMode
  onBack: () => void
  onApply: (dir: DeviceDir, mode: DirMode) => void
  onRefresh: () => void
}) {
  const ds = useSource()
  const [path, setPath] = useState(initialPath)
  const [draft, setDraft] = useState<string>()
  const [mode, setMode] = useState(initialMode)
  const [saving, setSaving] = useState(false)
  const [waiting, setWaiting] = useState<string>()
  const [error, setError] = useState('')
  const query = useAsync(ds => ds.browseMyDeviceDirectory!(device.id, path), [device.id, path])
  const folder = query.error || query.loading ? undefined : query.data
  const input = draft ?? folder?.path ?? path
  const editing = draft !== undefined && draft !== (folder?.path ?? path)
  const preview = !editing ? folder?.dir : undefined
  const known = preview && device.dirs?.find(dir => dir.id === preview.id)
  const selected = known ?? preview
  const online = device.status === 'online'
  const busy = saving || !!waiting
  const ready = selected && online && dirModes(selected, harness).includes(mode)
  const refresh = useRef(onRefresh)
  refresh.current = onRefresh

  // 目录登记成功后仍可能在等 Worker 腾出槽位。以界面收到的同一设备最新上报为准。
  useEffect(() => {
    if (!waiting) return
    refresh.current()
    const timer = window.setInterval(() => refresh.current(), 1200)
    const timeout = window.setTimeout(() => {
      setWaiting(undefined)
      setError('已保存，设备还未同步。请等当前任务结束后刷新目录。')
    }, 12_000)
    return () => { window.clearInterval(timer); window.clearTimeout(timeout) }
  }, [waiting])

  useEffect(() => {
    if (!waiting || known?.id !== waiting || !online) return
    setWaiting(undefined)
    if (!dirModes(known, harness).includes(mode)) {
      setError('设备不支持所选运行方式，请重新选择。')
      return
    }
    onApply(known, mode)
  }, [waiting, known, mode, harness, online, onApply])

  function visit(next: string) {
    const target = next.trim()
    if (!target || busy) return
    setError('')
    setDraft(undefined)
    if (path === target) query.reload()
    else setPath(target)
  }

  async function apply() {
    if (!folder || !selected || busy || !ready) return
    if (known) return onApply(known, mode)
    setSaving(true)
    setError('')
    try {
      await ds.addMyDeviceDirectory!(device.id, { path: folder.path, id: selected.id })
      setWaiting(selected.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : '授权失败，请检查目录后重试。')
    } finally { setSaving(false) }
  }

  return <div className="workspace-pop-body">
    <div className="workspace-pop-head">
      <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="返回已授权目录" title="返回已授权目录" onClick={onBack}><ArrowLeft aria-hidden /></button>
      <div><strong>浏览文件夹</strong><span className="faint truncate">{device.displayName}</span></div>
      <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="刷新文件夹" title="刷新文件夹" disabled={busy}
        onClick={() => { onRefresh(); visit(input) }}><RefreshCw aria-hidden /></button>
    </div>
    <div className="workspace-path-bar">
      <button type="button" className="btn btn-ghost btn-icon" aria-label="主目录" title="主目录" disabled={busy} onClick={() => visit('~')}><House aria-hidden /></button>
      <button type="button" className="btn btn-ghost btn-icon" aria-label="上一级" title="上一级" disabled={busy || !folder?.parent} onClick={() => folder?.parent && visit(folder.parent)}><ArrowUp aria-hidden /></button>
      <input className="input mono" autoFocus aria-label="文件夹路径" autoComplete="off" spellCheck={false} value={input} placeholder="~/项目 或绝对路径" disabled={busy}
        onFocus={event => event.target.select()} onChange={event => { setDraft(event.target.value); setError('') }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            visit(input)
          }
        }} />
      <button type="button" className="btn btn-ghost btn-icon" aria-label="前往此路径" title="前往此路径" disabled={busy || !input.trim()} onClick={() => visit(input)}><ArrowRight aria-hidden /></button>
    </div>
    {editing ? <p className="workspace-pop-note" role="status">按回车或点击右箭头打开路径。</p>
      : query.loading ? <div role="status" aria-label="读取文件夹"><SkeletonRows rows={3} gap={10} /></div>
      : query.error ? <p className="workspace-pop-note" role="alert">{query.error.message}</p>
      : folder && <>
        <div className="workspace-dirs" key={folder.path} role="group" aria-label="子文件夹">
          {folder.entries.map(name => <button type="button" className="btn btn-ghost workspace-option" key={name} disabled={busy}
            title={name} onClick={() => visit(`${folder.path}/${name}`)}>
            <Folder aria-hidden /><span className="truncate">{name}</span><ChevronRight aria-hidden />
          </button>)}
          {!folder.entries.length && <p className="workspace-pop-note">没有可浏览的子文件夹。</p>}
        </div>
        {folder.truncated && <p className="workspace-pop-note">仅显示部分文件夹，可直接粘贴完整路径。</p>}
        {selected ? <>
          <div className="workspace-target mono">{folder.path}</div>
          <WorkspaceModes dir={selected} harness={harness} mode={mode} onChange={setMode} disabled={busy} />
        </> : <p className="workspace-pop-note">请选择项目文件夹，不能授权整个主目录。</p>}
      </>}
    {error && <p className="workspace-pop-note" role="alert">{error}</p>}
    {selected && <div className="workspace-pop-footer">
      <span className="faint" role="status">{!online ? '设备离线，连接后可使用。' : waiting ? '已保存，等待设备同步…' : known ? '此目录已授权' : '授权后，此设备会记住该目录。'}</span>
      <button type="button" className="btn btn-primary btn-sm" aria-busy={busy} disabled={busy || !ready} onClick={apply}>
        {waiting ? '同步中…' : known ? '使用此目录' : '授权并使用'}
      </button>
    </div>}
  </div>
}
