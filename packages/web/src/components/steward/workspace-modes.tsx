import type { DeviceDir } from '@meshonal/core'
import { Segmented } from '../ui'
import { dirModes, type DirMode } from './talk'

const MODES = {
  dir: { label: '直接修改', note: '在原目录执行。改文件和跑命令不逐条确认。' },
  worktree: { label: '独立 worktree', note: '在独立的 Git 工作树执行，不会自动合并回原目录。' },
  read: { label: '只读', note: '只读文件，不修改文件。' },
} satisfies Record<DirMode, { label: string; note: string }>

export function WorkspaceModes({ dir, harness, mode, onChange, disabled }: {
  dir: DeviceDir
  harness?: string
  mode: DirMode
  onChange: (mode: DirMode) => void
  disabled?: boolean
}) {
  const modes = dirModes(dir, harness)
  return <div className="workspace-modes">
    <strong>运行方式</strong>
    {!modes.includes(mode)
      ? <div className="workspace-mode-choices">{modes.map(value => <button className="btn btn-sm" type="button"
          key={value} disabled={disabled} onClick={() => onChange(value)}>{MODES[value].label}</button>)}</div>
      : modes.length > 1 ? <Segmented size="sm" ariaLabel="运行方式" value={mode} onChange={onChange}
          options={modes.map(value => ({ value, label: MODES[value].label, disabled }))} />
      : <span>{MODES.dir.label}</span>}
    <p className="workspace-pop-note">{modes.includes(mode) ? MODES[mode].note : '当前目录不支持原运行方式，请重新选择。'}</p>
  </div>
}
