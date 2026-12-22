import { useRef, useState } from 'react'
import { ChevronDown, Lock, Plus, Settings2, TriangleAlert, type LucideIcon, type LucideProps } from 'lucide-react'
import type { StewardRuntime, UserDevice } from '@meshonal/core'
import { BeeGlyph } from '../bee-glyph'
import { BrandIcon, harnessIconKey } from '../brand/brand-icon'
import { EFFORT_LABEL } from '../harness-picker/types'
import { Menu, type MenuItem } from '../ui'
import { DeviceRuntimePicker } from './device-runtime-picker'
import { WorkspacePicker } from './workspace-picker'
import { agentName, agentState, deviceAgents, deviceStatusText, DIR_MODE_LABEL, dirMode, dirName, findTarget, pickAgent, talkBlocker } from './talk'
import './talk.css'

export function AgentIcon({ harness, size = 14, className }: { harness: string; size?: number; className?: string }) {
  return <BrandIcon k={harnessIconKey({ id: harness })} label={agentName(harness)} size={size} className={className} />
}

// Menu 的图标位只收 lucide 图标：品牌图标包一层，按 harness 缓存，组件身份不随渲染变
const glyphs = new Map<string, LucideIcon>()
export function agentGlyph(harness: string): LucideIcon {
  let glyph = glyphs.get(harness)
  if (!glyph) {
    glyph = (({ className }: LucideProps) => <AgentIcon harness={harness} className={className} />) as unknown as LucideIcon
    glyphs.set(harness, glyph)
  }
  return glyph
}

function deviceItems(device: UserDevice, value: StewardRuntime | undefined, onChange: (next: StewardRuntime) => void): MenuItem[] {
  const section = `${device.displayName} · ${deviceStatusText(device)}`
  const agents = deviceAgents(device)
  if (!agents.length)
    return [{
      id: `${device.id}:none`, section, separator: true, disabled: true, onSelect: () => {},
      label: device.status === 'pending' ? '还没配对' : device.agents?.length ? '没装能用的 Agent' : '还没报告装了哪些 Agent',
      description: device.status === 'pending' ? '在这台电脑上运行 Link，粘贴配对码' : device.agents?.length ? '装好 Claude Code、Codex 等并登录后会出现在这里' : '设备连上之后会列出来',
    }]
  return agents.map((agent, i) => {
    const state = agentState(device, agent)
    return {
      id: `${device.id}:${agent.harness}`,
      section: i === 0 ? section : undefined,
      separator: i === 0,
      icon: agentGlyph(agent.harness),
      label: agentName(agent.harness, agent),
      description: state.note,
      disabled: !state.ok,
      checked: value?.device === device.id && value.harness === agent.harness,
      onSelect: () => onChange(pickAgent(device, agent.harness, value)),
    }
  })
}

/**
 * 管家页输入框左下角的「跟谁对话」（docs/design/46 §4）：管家，或某台设备上的某个 Agent；选了 Agent 再选目录和工作方式。
 * 只在还没有会话时能换：设备会话绑定了设备、Agent 和目录。
 */
export function TalkPicker({ value, onChange, devices, stewardName, onManage, onOpen }: {
  value?: StewardRuntime
  onChange: (next: StewardRuntime | undefined) => void
  devices: UserDevice[]
  stewardName: string
  onManage: () => void
  /** 打开菜单时重拉设备，在线状态跟得上 */
  onOpen?: () => void
}) {
  const btn = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const { device, agent } = findTarget(value, devices)
  const blocker = talkBlocker(value, devices)
  const items: MenuItem[] = [
    { id: 'steward', label: stewardName, icon: BeeGlyph, description: '帮我派活、查进度、处理等我决定的事', checked: !value?.device, onSelect: () => onChange(undefined) },
    ...devices.flatMap((d) => deviceItems(d, value, onChange)),
    devices.length
      ? { id: 'manage', label: '管理我的设备…', icon: Settings2, separator: true, onSelect: onManage }
      : { id: 'add', label: '添加我的电脑…', icon: Plus, separator: true, description: '配对以后，可以直接和上面的 Claude Code、Codex 等对话', onSelect: onManage },
  ]
  const label = value?.device ? `${agentName(value.harness ?? '', agent)} · ${device?.displayName ?? '已移除的设备'}` : stewardName
  return (
    <div className="talk-controls" data-device={Boolean(value?.device) || undefined}>
      <button
        ref={btn}
        type="button"
        className="btn btn-ghost btn-sm talk-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`跟谁对话：${label}`}
        title={blocker ?? '跟谁对话'}
        onClick={() => {
          onOpen?.()
          setOpen(true)
        }}
      >
        {value?.device ? <AgentIcon harness={value.harness ?? ''} /> : <BeeGlyph aria-hidden />}
        <span className="truncate">{label}</span>
        {blocker && <TriangleAlert className="talk-warn" aria-label={blocker} />}
        <ChevronDown className="talk-chev" aria-hidden />
      </button>
      <Menu open={open} onClose={() => setOpen(false)} anchor={btn} placement="top-start" ariaLabel="跟谁对话" minWidth={260} items={items} />
      {value && device && <WorkspacePicker key={`${device.id}:${value.harness}`} device={device} value={value} onChange={onChange} onRefresh={onOpen} onManage={onManage} />}
      {value && agent && !blocker && <DeviceRuntimePicker runtime={value} agent={agent} onChange={onChange} />}
    </div>
  )
}

/** 已有的设备会话：只显示当前配置，不去改已绑定的会话。 */
export function DeviceChip({ runtime, devices }: { runtime: StewardRuntime; devices: UserDevice[] | undefined }) {
  const { device, agent, dir } = findTarget(runtime, devices)
  const blocker = talkBlocker(runtime, devices)
  const name = agentName(runtime.harness ?? '', agent)
  const where = [dir && dirName(dir.label), DIR_MODE_LABEL[dirMode(runtime)]].filter(Boolean).join(' · ')
  const model = [runtime.model, runtime.effort && `思考：${EFFORT_LABEL[runtime.effort]}`].filter(Boolean).join(' · ')
  const location = `${name} · ${device?.displayName ?? '已移除的设备'}`
  const title = [location, dir?.label, DIR_MODE_LABEL[dirMode(runtime)], model, blocker ?? '此会话的运行设置已固定；要换请开新会话'].filter(Boolean).join('\n')
  return (
    <span className="talk-chip" title={title}>
      <AgentIcon harness={runtime.harness ?? ''} />
      <span className="truncate">
        {location}
        {where && <span className="faint"> · {where}</span>}
        {model && <span className="faint"> · {model}</span>}
      </span>
      {blocker ? <TriangleAlert className="talk-warn" aria-label={blocker} /> : <Lock className="talk-lock" aria-hidden />}
    </span>
  )
}
