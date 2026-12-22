import { useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Folder, FolderGit2, FolderOpen, RefreshCw, Search } from 'lucide-react'
import type { DeviceDir, StewardRuntime, UserDevice } from '@meshonal/core'
import { currentPlatformIdentity, stewardUser } from '../../lib/acting-user'
import { useAsync } from '../../api'
import { Popover } from '../ui'
import { LocalFolderPicker } from './local-folder-picker'
import { WorkspaceModes } from './workspace-modes'
import { DIR_MODE_LABEL, dirMode, dirModes, dirName, findTarget, pickDir, workspaceOptions, workspacePath, workspaceSelection, type DirMode } from './talk'
import './workspace-picker.css'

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

export function WorkspacePicker({ device, value, onChange, onRefresh, onManage }: {
  device: UserDevice
  value: StewardRuntime
  onChange: (next: StewardRuntime) => void
  onRefresh?: () => void
  onManage: () => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [browsing, setBrowsing] = useState<string>()
  const local = device.source === 'local' && !!device.local
  const host = useAsync(async ds => open && local && ds.browseMyDeviceDirectory && ds.addMyDeviceDirectory
    ? ds.myDeviceHost?.() : undefined, [open, local, device.id])
  const canBrowse = host.data?.canBrowseLocalDirs && !!onRefresh
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<string>()
  const [mode, setMode] = useState<DirMode>('dir')
  const { dir } = findTarget(value, [device])
  const missing = !!value.dir && !dir
  const label = dir ? [dirName(dir.label), DIR_MODE_LABEL[dirMode(value)]].filter(Boolean).join(' · ') : missing ? '目录不可用' : '默认工作目录'
  const recent = open ? recentDir(device) : undefined
  const dirs = workspaceOptions(device.dirs ?? [], query, recent)
  const path = canBrowse ? workspacePath(query) : undefined
  const selected = workspaceSelection(dirs, pending, path)
  const close = () => setOpen(false)

  function show() {
    setBrowsing(undefined)
    setQuery('')
    setPending(dir?.id)
    setMode(dirMode(value))
    setOpen(true)
    onRefresh?.()
  }

  function select(next: DeviceDir) {
    setPending(next.id)
    if (path) setQuery('')
  }

  function apply(target: DeviceDir, nextMode: DirMode) {
    if (device.status !== 'online' || !dirModes(target, value.harness).includes(nextMode)) return
    onChange(pickDir(value, target, nextMode))
    remember(device, target)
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
      {open && (browsing && onRefresh
        ? <LocalFolderPicker device={device} initialPath={browsing} harness={value.harness} initialMode={mode}
            onBack={() => setBrowsing(undefined)} onApply={apply} onRefresh={onRefresh} />
        : <div className="workspace-pop-body">
        <div className="workspace-pop-head">
          <div><strong>选择工作目录</strong><span className="faint truncate">{device.displayName}</span></div>
          {onRefresh && <button className="btn btn-ghost btn-icon btn-sm" type="button" aria-label="刷新工作目录" title="刷新工作目录" onClick={onRefresh}><RefreshCw aria-hidden /></button>}
        </div>
        <label className="workspace-search">
          <Search aria-hidden />
          <input className="input" autoFocus aria-label="搜索工作目录" value={query} placeholder={canBrowse ? '搜索目录或粘贴路径' : '搜索名称或路径'} autoComplete="off"
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                if (path) setBrowsing(path)
              }
            }} />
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
          {!dirs.length && !path && <p className="workspace-pop-note" role="status">{device.dirs?.length ? '没有匹配的工作目录。' : '设备还没上报可选目录。未指定时使用设备默认目录。'}</p>}
        </div>
        {canBrowse && <button type="button" className="workspace-option workspace-browse btn btn-ghost" onClick={() => setBrowsing(path ?? '~')}>
          <FolderOpen aria-hidden />
          <span>{path ? '打开此路径' : '浏览其他文件夹'}</span>
          <ChevronRight aria-hidden />
        </button>}
        {host.error && <p className="workspace-pop-note" role="alert">无法获取本机目录权限。<button type="button" className="btn btn-ghost btn-sm" onClick={host.reload}>重试</button></p>}
        {host.data && !canBrowse && <p className="workspace-pop-note">{host.data.canUseHost
          ? '当前版本请通过「管理我的设备」添加目录。'
          : '仅有本机访问权限的账号可以浏览其他文件夹。'}</p>}
        {!local && <p className="workspace-pop-note">{device.source === 'ssh'
          ? '这是 SSH 设备，工作目录由远端连接配置指定。'
          : '请在目标设备上用 Link 的 --dir 或 --workspace-root 添加目录，然后刷新。'}</p>}
        {selected && <WorkspaceModes dir={selected} harness={value.harness} mode={mode} onChange={setMode} />}
        <div className="workspace-pop-footer">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { close(); onManage() }}>管理我的设备</button>
          <button type="button" className="btn btn-primary btn-sm"
            disabled={!selected || device.status !== 'online' || !dirModes(selected, value.harness).includes(mode)}
            onClick={() => selected && apply(selected, mode)}>使用此目录</button>
        </div>
      </div>)}
    </Popover>
  </>
}
