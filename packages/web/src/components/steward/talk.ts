import type { DeviceAgentCapability, DeviceDir, RuntimeCatalog, StewardRuntime, UserDevice } from '@meshonal/core'

/** 设备上报的 Agent 没带显示名时用这里的；都对不上就直接用 id。 */
const AGENT_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', pi: 'Pi', opencode: 'OpenCode',
  'gemini-cli': 'Gemini CLI', 'cursor-agent': 'Cursor Agent', 'qwen-code': 'Qwen Code', 'kimi-cli': 'Kimi CLI', goose: 'Goose',
}

export function agentName(harness: string, agent?: Pick<DeviceAgentCapability, 'displayName'>): string {
  const name = agent?.displayName ?? AGENT_NAMES[harness]
  if (harness === 'antigravity' && name === 'Antigravity') return 'Antigravity (agy)'
  return name ?? harness
}

export interface TalkTarget {
  device?: UserDevice
  agent?: DeviceAgentCapability
  dir?: DeviceDir
}

/** 会话的 runtime 对应到哪台设备、哪个 Agent、哪个目录；目录缺省是设备报的第一个（和 Hub 的取法一致）。 */
export function findTarget(runtime: StewardRuntime | null | undefined, devices: UserDevice[] | undefined): TalkTarget {
  if (!runtime?.device) return {}
  const device = devices?.find((d) => d.id === runtime.device)
  const agent = device?.agents?.find((a) => a.harness === runtime.harness)
  const dir = runtime.dir ? device?.dirs?.find((d) => d.id === runtime.dir) : device?.dirs?.[0]
  return { device, agent, dir }
}

/** Link 只能对这两个强制只读。 */
export const canReadOnly = (harness: string | undefined) => harness === 'codex' || /^claude-code(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,31})?$/.test(harness ?? '')

/** 在目录里怎么做：只读、直接改、会话专用 worktree（只有 Git 仓库有）。 */
export type DirMode = 'read' | 'dir' | 'worktree'

/** 选中某台设备上的 Agent：同一台设备上换 Agent 时保留目录和工作方式（新 Agent 不能只读时退回直接改）。 */
export function pickAgent(device: UserDevice, harness: string, prev?: StewardRuntime | null): StewardRuntime {
  const same = prev?.device === device.id
  if (same && prev.harness === harness) return prev
  const dir = (same ? prev.dir : undefined) ?? device.dirs?.[0]?.id
  const runtime: StewardRuntime = { device: device.id, harness, ...(dir ? { dir } : {}) }
  if (same && prev.workspace === 'worktree') runtime.workspace = 'worktree'
  if (same && prev?.readOnly && canReadOnly(harness)) runtime.readOnly = true
  return runtime
}

export function deviceModelIds(agent: DeviceAgentCapability): string[] {
  return agent.transport === 'custom' ? [] : [...new Set(agent.models?.filter(id => id.trim()))]
}

/** Link 只报模型 ID；用同一个 harness 的自带目录补已知档位，不用空间 Provider 或猜测档。 */
export function deviceModelEfforts(agent: DeviceAgentCapability, model: string | undefined, catalog?: RuntimeCatalog): NonNullable<StewardRuntime['effort']>[] {
  if (!model || !deviceModelIds(agent).includes(model)) return []
  const harness = catalog?.harnesses.find(h => h.id === agent.harness && !h.custom)
  if (!harness?.own || harness.own.source === 'preset' || (agent.transport !== 'acp' && !harness.capabilities.effortOverride)) return []
  return harness.own.models.find(m => m.id === model && !m.deprecated && m.reasoning !== false)?.efforts ?? []
}

/** 新模型的默认档可能不同，不沿用上一个模型的覆盖值。 */
export function pickDeviceModel(runtime: StewardRuntime, model?: string): StewardRuntime {
  const next = { ...runtime }
  delete next.effort
  if (model) next.model = model
  else delete next.model
  return next
}

/** 换目录和工作方式。 */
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

export const DIR_MODE_LABEL: Record<DirMode, string | undefined> = { read: '只读', dir: undefined, worktree: '独立 worktree' }

/** 设备上装了的 Agent，能用的排前面；没装的不列（Link 会把探测过的都报上来）。 */
export function deviceAgents(device: UserDevice): DeviceAgentCapability[] {
  return (device.agents ?? []).filter((a) => a.state !== 'missing').sort((a, b) => Number(b.available) - Number(a.available))
}

/** 菜单里 Agent 那一行：能不能选，不能选时说明原因。 */
export function agentState(device: UserDevice, agent: DeviceAgentCapability): { ok: boolean; note?: string } {
  if (device.status !== 'online') return { ok: false, note: device.status === 'pending' ? '设备还没配对' : '设备离线' }
  if (agent.available) {
    const count = deviceModelIds(agent).length
    const status = agent.state === 'auth_unknown' ? '登录状态未知' : undefined
    const note = [count ? `${count} 个模型` : undefined, status].filter(Boolean).join(' · ')
    return { ok: true, note: note || undefined }
  }
  const note = agent.state === 'needs_login' ? '未登录' : agent.state === 'missing' ? '没装' : agent.state === 'installing' ? '正在安装' : agent.reason?.split('\n')[0]
  return { ok: false, note: note || '不可用' }
}

/** 发出前就知道这一轮发不出去的原因（设备离线、被移除、Agent 不可用）；能发时返回 undefined。 */
export function talkBlocker(runtime: StewardRuntime | null | undefined, devices: UserDevice[] | undefined): string | undefined {
  if (!runtime?.device || !devices) return undefined
  const { device, agent } = findTarget(runtime, devices)
  if (!device) return '这台设备已经移除了'
  if (device.status !== 'online') return `${device.displayName} ${device.status === 'pending' ? '还没配对' : '离线'}，回到线上之后才能对话`
  if (!agent) return `${device.displayName} 上没有 ${agentName(runtime.harness ?? '')}`
  const state = agentState(device, agent)
  return state.ok ? undefined : `${agentName(agent.harness, agent)}：${state.note}`
}

/** 按钮上只写目录名，完整路径放在菜单的说明里。 */
export function dirName(label: string): string {
  return label.replace(/\/+$/, '').split('/').pop() || label
}

export function dirModes(dir: DeviceDir, harness?: string): DirMode[] {
  return ['dir', ...(dir.git ? ['worktree' as const] : []), ...(canReadOnly(harness) ? ['read' as const] : [])]
}

/** 每台设备只列自己的目录，最近项排前；搜索可以用完整路径区分同名目录。 */
export function workspaceOptions(dirs: DeviceDir[], query: string, recent?: string): DeviceDir[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return dirs.filter(dir => terms.every(term => dir.label.toLowerCase().includes(term)))
    .sort((a, b) => Number(b.id === recent) - Number(a.id === recent))
}

export function workspacePath(query: string): string | undefined {
  const path = query.trim()
  return path === '~' || path.startsWith('~/') || path.startsWith('/') ? path : undefined
}

/** 输入完整路径时，不让前缀相同的旧目录代替要打开的目录。 */
export function workspaceSelection(dirs: DeviceDir[], pending: string | undefined, path?: string): DeviceDir | undefined {
  return dirs.find(dir => dir.id === pending && (!path || path === dir.label))
}

/** 会话头和悬停卡上的「设备 › Agent › 目录」；设备已移除时写设备 id。 */
export function devicePath(runtime: StewardRuntime, devices: UserDevice[] | undefined): string {
  const { device, agent, dir } = findTarget(runtime, devices)
  return [device?.displayName ?? '已移除的设备', agentName(runtime.harness ?? '', agent), dir?.label].filter(Boolean).join(' › ')
}

/**
 * 团队只收到所选回复，不自动附加个人会话标题、设备名或目录。
 * 开头写一行「目标：」：需求的目标取自这一行，不写就会取到回复的第一行（常常是个小标题）。
 */
export function submitDraft(text: string): { title: string; description: string } {
  const first = text.split('\n').find((line) => line.trim())?.replace(/^\s*(#{1,6}|[-*>]|\d+[.)])\s*/, '') ?? ''
  const name = first.trim().slice(0, 120)
  return {
    title: name,
    description: `目标：${name}\n\n${text.trim()}`,
  }
}

/** 改标题时，预填的「目标：」行还是旧标题就跟着改；人改过这一行就不动。 */
export function retitleGoal(body: string, from: string, to: string): string {
  const line = `目标：${from}\n`
  return body.startsWith(line) ? `目标：${to}\n${body.slice(line.length)}` : body
}

/** 侧栏那一行的状态：在跑几个、离线、待配对。 */
export function deviceStatusText(device: UserDevice): string {
  if (device.status === 'pending') return '待配对'
  if (device.status === 'offline') return '离线'
  return device.activeCount ? `${device.activeCount} 在跑` : '在线'
}
