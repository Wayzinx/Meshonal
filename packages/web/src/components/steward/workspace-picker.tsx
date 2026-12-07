import { useRef, useState } from 'react'
import { Check, ChevronDown, Folder, FolderGit2, RefreshCw, Search } from 'lucide-react'
import type { DeviceDir, StewardRuntime, UserDevice } from '@meshonal/core'
import { currentPlatformIdentity, stewardUser } from '../../lib/acting-user'
import { Popover, Segmented } from '../ui'
import { DIR_MODE_LABEL, dirMode, dirModes, dirName, findTarget, pickDir, workspaceOptions, type DirMode } from './talk'
import './workspace-picker.css'

const MODES = {
  dir: { label: '直接修改', note: '在原目录执行。改文件和跑命令不逐条确认。' },
  worktree: { label: '独立 worktree', note: '在这个会话的独立 Git 工作树执行；不会自动合并回原目录。' },
  read: { label: '只读', note: '只读文件，不修改文件。' },
} satisfies Record<DirMode, { label: string; note: string }>

function recentKey(device: UserDevice): string {
  const identity = currentPlatformIdentity()
  const owner = identity?.mode === 'gateway' ? identity.id : stewardUser() ?? identity?.id
  return `meshonal.personal.workspace:${JSON.stringify([owner, device.id])}`
}

function recentDir(device: UserDevice): string | undefined {
  try { return localStorage.getItem(recentKey(device)) ?? undefined }
  catch { return undefined }
}

function remember(device: UserDevice, dir: DeviceDir) {
  // 只记本浏览器中的目录 id，不把设备路径或执行方式写入偏好。
  try { localStorage.setItem(recentKey(device), dir.id) } catch { /* 隐私模式下不影响选择 */ }
}

export function WorkspacePicker({ device, value, onChange, onRefresh }: {
  device: UserDevice
  value: StewardRuntime
  onChange: (next: StewardRuntime) => void
  onRefresh?: () => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<string>()
  const [mode, setMode] = useState<DirMode>('dir')
  const { dir } = findTarget(value, [device])
  const missing = !!value.dir && !dir
  const label = dir ? [dirName(dir.label), DIR_MODE_LABEL[dirMode(value)]].filter(Boolean).join(' · ') : missing ? '目录不可用' : '默认工作目录'
  const recent = open ? recentDir(device) : undefined
  const dirs = workspaceOptions(device.dirs ?? [], query, recent)
  const selected = device.dirs?.find(item => item.id === pending)
  const modes = selected ? dirModes(selected, value.harness) : []
  const activeMode = modes.includes(mode) ? mode : 'dir'
  const close = () => setOpen(false)

  function show() {
    setQuery('')
    setPending(dir?.id)
    setMode(dirMode(value))
    setOpen(true)
    onRefresh?.()
  }

  function select(next: DeviceDir) {
    setPending(next.id)
    if (!dirModes(next, value.harness).includes(activeMode)) setMode('dir')
  }

  function apply() {
    if (!selected || device.status !== 'online') return
    onChange(pickDir(value, selected, activeMode))
    remember(device, selected)
    close()
    trigger.current?.focus()
  }

  return <>
    <button type="button" ref={trigger} className="btn btn-ghost btn-sm talk-dir" aria-haspopup="dialog" aria-expanded={open}
      aria-label={`工作目录：${label}`} title={dir?.label ?? label} onClick={open ? close : show}>
      <Folder aria-hidden />
      <span className="truncate">{label}</span>
      <ChevronDown className="talk-chev" aria-hidden />
    </button>
    <Popover anchor={trigger} open={open} onClose={close} role="dialog" ariaLabel="选择工作目录" className="workspace-pop">
      {open && <div className="workspace-pop-body">
        <div className="workspace-pop-head">
          <div><strong>选择工作目录</strong><span className="faint truncate">{device.displayName}</span></div>
          {onRefresh && <button className="btn btn-ghost btn-icon btn-sm" type="button" aria-label="刷新工作目录" title="刷新工作目录" onClick={onRefresh}><RefreshCw aria-hidden /></button>}
        </div>
        <label className="workspace-search">
          <Search aria-hidden />
          <input className="input" autoFocus aria-label="搜索工作目录" value={query} placeholder="搜索名称或路径" onChange={event => setQuery(event.target.value)} />
        </label>
        {missing && <p className="workspace-pop-note" role="status">原目录已不在设备的列表中，请重新选择。</p>}
        {device.status !== 'online' && <p className="workspace-pop-note" role="status">设备不在线。设备连上后再选择目录。</p>}
        <div className="workspace-dirs" role="group" aria-label="设备已上报的目录">
          {dirs.map(item => {
            const Icon = item.git ? FolderGit2 : Folder
            const checked = item.id === selected?.id
            return <button type="button" key={item.id} className="workspace-option btn btn-ghost" aria-pressed={checked} title={item.label} onClick={() => select(item)}>
              <Icon aria-hidden />
              <span className="workspace-option-text"><span className="workspace-option-name">{dirName(item.label)}{item.id === recent && <small>最近</small>}</span><span className="faint mono workspace-option-path">{item.label}</span></span>
              {checked && <Check className="workspace-option-check" aria-hidden />}
            </button>
          })}
          {!dirs.length && <p className="workspace-pop-note" role="status">{device.dirs?.length ? '没有匹配的工作目录。' : '设备还没上报可选目录。未指定时使用设备默认目录。'}</p>}
        </div>
        {selected && <div className="workspace-modes">
          <strong>运行方式</strong>
          {modes.length > 1 ? <Segmented size="sm" ariaLabel="运行方式" value={activeMode} onChange={setMode}
            options={modes.map(value => ({ value, label: MODES[value].label }))} /> : <span>{MODES.dir.label}</span>}
          <p className="workspace-pop-note">{MODES[activeMode].note}</p>
        </div>}
        <div className="workspace-pop-footer">
          <span className="faint">只显示这台设备已授权的目录</span>
          <button type="button" className="btn btn-primary btn-sm" disabled={!selected || device.status !== 'online'} onClick={apply}>使用此目录</button>
        </div>
      </div>}
    </Popover>
  </>
}
