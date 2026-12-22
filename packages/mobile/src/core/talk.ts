import type { DeviceAgentCapability, DeviceDir, StewardRuntime, UserDevice } from '@meshonal/core'

/**
 * 个人模式「跟谁对话」逻辑（对齐 docs/design/46 §4、§6）：
 * 选管家，或选某台账号设备上的 Agent、允许目录与工作方式（直接改 / 独立 worktree / 只读）。
 */

const AGENT_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  pi: 'Pi',
  opencode: 'OpenCode',
  'gemini-cli': 'Gemini CLI',
  'cursor-agent': 'Cursor Agent',
  'qwen-code': 'Qwen Code',
  'kimi-cli': 'Kimi CLI',
  goose: 'Goose',
}

export type DirMode = 'dir' | 'worktree' | 'read'

export function agentName(harness: string, agent?: Pick<DeviceAgentCapability, 'displayName'>): string {
  return agent?.displayName ?? AGENT_NAMES[harness] ?? harness
}

export const canReadOnly = (harness: string | undefined): boolean => harness === 'codex' || /^claude-code(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,31})?$/.test(harness ?? '')

export function deviceAgents(device: UserDevice): DeviceAgentCapability[] {
  return (device.agents ?? [])
    .filter((a) => a.state !== 'missing')
    .sort((a, b) => Number(b.available) - Number(a.available))
}

export function agentState(device: UserDevice, agent: DeviceAgentCapability): { ok: boolean; note?: string } {
  if (device.status !== 'online') return { ok: false, note: device.status === 'pending' ? '设备待配对' : '设备离线' }
  if (agent.available) {
    const count = deviceModelIds(agent).length
    const status = agent.state === 'auth_unknown' ? '登录状态未知' : undefined
    const note = [count ? `${count} 个模型` : undefined, status].filter(Boolean).join(' · ')
    return { ok: true, note: note || undefined }
  }
  const note =
    agent.state === 'needs_login'
      ? '未登录'
      : agent.state === 'missing'
        ? '未安装'
        : agent.state === 'installing'
          ? '安装中'
          : agent.reason?.split('\n')[0]
  return { ok: false, note: note || '不可用' }
}

export function findTarget(runtime: StewardRuntime | null | undefined, devices: UserDevice[] | undefined) {
  if (!runtime?.device) return {}
  const device = devices?.find((d) => d.id === runtime.device)
  const agent = device?.agents?.find((a) => a.harness === runtime.harness)
  const dir = runtime.dir ? device?.dirs?.find((d) => d.id === runtime.dir) : device?.dirs?.[0]
  return { device, agent, dir }
}

export function pickAgent(device: UserDevice, harness: string, prev?: StewardRuntime | null): StewardRuntime {
  const same = prev?.device === device.id
  if (same && prev.harness === harness) return prev
  const dir = (same ? prev.dir : undefined) ?? device.dirs?.[0]?.id
  const runtime: StewardRuntime = { device: device.id, harness, ...(dir ? { dir } : {}) }
  if (same && prev.workspace === 'worktree') runtime.workspace = 'worktree'
  if (same && prev?.readOnly && canReadOnly(harness)) runtime.readOnly = true
  return runtime
}

export function pickDir(runtime: StewardRuntime, dir: DeviceDir, mode: DirMode): StewardRuntime {
  const next: StewardRuntime = { ...runtime, dir: dir.id }
  delete next.workspace
  delete next.readOnly
  if (mode === 'worktree' && dir.git) next.workspace = 'worktree'
  if (mode === 'read' && canReadOnly(runtime.harness)) next.readOnly = true
  return next
}

export function dirMode(runtime: Pick<StewardRuntime, 'readOnly' | 'workspace'>): DirMode {
  return runtime.readOnly ? 'read' : runtime.workspace === 'worktree' ? 'worktree' : 'dir'
}

export function dirModes(dir: DeviceDir, harness?: string): DirMode[] {
  return ['dir', ...(dir.git ? ['worktree' as const] : []), ...(canReadOnly(harness) ? ['read' as const] : [])]
}

export function dirModeLabel(mode: DirMode): string {
  if (mode === 'read') return '只读'
  if (mode === 'worktree') return '独立 worktree'
  return '直接改'
}

export function dirShortName(label: string): string {
  return label.replace(/\/+$/, '').split('/').pop() || label
}

export function devicePath(runtime: StewardRuntime, devices: UserDevice[] | undefined): string {
  const { device, agent, dir } = findTarget(runtime, devices)
  return [device?.displayName ?? '已移除的设备', agentName(runtime.harness ?? '', agent), dir ? dirShortName(dir.label) : undefined]
    .filter(Boolean)
    .join(' › ')
}

export function deviceStatusText(device: UserDevice): string {
  if (device.status === 'pending') return '待配对'
  if (device.status === 'offline') return '离线'
  return device.activeCount ? `${device.activeCount} 在跑` : '在线'
}

export function talkBlocker(runtime: StewardRuntime | null | undefined, devices: UserDevice[] | undefined): string | undefined {
  if (!runtime?.device || !devices) return undefined
  const { device, agent } = findTarget(runtime, devices)
  if (!device) return '这台设备已移除，无法继续发送'
  if (device.status !== 'online') return `${device.displayName} ${device.status === 'pending' ? '尚未配对' : '当前离线'}，回到线上后可继续`
  if (!agent) return `${device.displayName} 上没有检测到 ${agentName(runtime.harness ?? '')}`
  const state = agentState(device, agent)
  return state.ok ? undefined : `${agentName(agent.harness, agent)}：${state.note}`
}

export function deviceModelIds(agent: DeviceAgentCapability): string[] {
  return agent.transport === 'custom' ? [] : [...new Set((agent.models ?? []).filter((id) => id.trim()))]
}
