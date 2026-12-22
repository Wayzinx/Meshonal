import type { Viewer } from '@meshonal/core'
import { deviceAgentNames, type LinkHarnessId, type SshConnectionState } from '../../api/devices.js'
import { ApiRequestError } from '../../api/client.js'

export const LINK_DOWNLOAD = '/downloads/meshonal-link.mjs'
export const PLATFORM_LABEL = { mac: 'Mac', linux: 'Linux' } as const

export const LINK_HARNESS_OPTIONS: Array<{ value: LinkHarnessId; label: string; hint: string }> = [
  { value: 'auto', label: '自动发现全部 Agent（推荐）', hint: '连接后由这台设备报告已安装的 Agent 和模型，无需在空间重填密钥。' },
  ...Object.entries(deviceAgentNames).map(([id, name]) => ({ value: id as LinkHarnessId, label: `仅 ${name}`,
    hint: id === 'codex' ? '仅接入这台设备的 Codex CLI（支持经典单槽沙箱模式）。' : `仅接入这台设备的 ${name}，其他 Agent 不会被调度。` })),
]

export const LINK_HARNESS_LABELS: Record<string, string> = { auto: '多 Agent 自动发现', ...deviceAgentNames }

export const SSH_STATE_LABELS: Record<SshConnectionState, string> = {
  connecting: 'SSH 隧道连接中',
  connected: 'SSH 隧道已连上',
  reconnecting: '断线重连中…',
  error: 'SSH 连接异常',
  stopped: '已断开',
}

export const LINK_HARNESS_SET = new Set<string>(LINK_HARNESS_OPTIONS.map(o => o.value))

export const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const DEVICE_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
export const SSH_TARGET = /^[A-Za-z0-9._@:+-][A-Za-z0-9._@:+%-]{0,255}$/

export function parseTagsInput(raw: string): { tags: string[]; invalid?: string } {
  const parts = raw.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean)
  const tags: string[] = []
  const seen = new Set<string>()
  for (const part of parts) {
    if (!DEVICE_TAG.test(part)) return { tags: [], invalid: part }
    if (!seen.has(part)) { seen.add(part); tags.push(part) }
  }
  return { tags: tags.slice(0, 16) }
}

export const ROLE_LABELS = {
  owner: 'Owner · 所有者',
  maintainer: 'Maintainer · 维护者',
  member: 'Member · 成员',
  viewer: 'Viewer · 访客',
} satisfies Record<NonNullable<Viewer['member']>['role'], string>

export function canManageDevices(viewer: Viewer | undefined, explicitUser: string | undefined, mock: boolean): boolean {
  return !mock && viewer?.member?.role === 'owner' && viewer.id !== 'web' && (explicitUser === undefined || viewer.id === explicitUser)
}

/** 无成员的本地空间会给 web 临时管理权限，但团队设备只接受已登记的实名成员。 */
export function deviceIdentityStep(viewer: Viewer | undefined, explicitUser: string | undefined, gateway: boolean) {
  if (!viewer || gateway) return
  if (viewer.id === 'web' && !explicitUser) return 'register'
  if (viewer.id === 'web' || !viewer.member || (explicitUser && explicitUser !== viewer.id)) return 'select'
  if (!explicitUser) return /^[\x21-\x7e]+$/.test(viewer.id) ? 'confirm' : 'select'
}

export function hubAddress(origin: string): string {
  const url = new URL(origin)
  if (url.protocol === 'http:' && url.hostname === 'localhost') url.hostname = '127.0.0.1'
  return url.origin
}

export function linkHub(value: string): string | undefined {
  if (!/^https?:\/\//i.test(value.trim()) || /[?#]/.test(value)) return
  try {
    const url = new URL(value)
    if (url.username || url.password || url.pathname !== '/') return
    if (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return hubAddress(url.origin)
  } catch {
    return undefined
  }
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export function linkCommand(hub: string, spaceId: string, nodeId: string, options?: { harness?: string; tags?: string[]; relink?: boolean }): string {
  const parts = [`node ~/Downloads/meshonal-link.mjs --hub ${quote(hub)} --space ${quote(spaceId)} --node ${quote(nodeId)}`]
  if (options?.harness && options.harness !== 'codex') parts.push(`--harness ${quote(options.harness)}`)
  for (const tag of options?.tags ?? []) parts.push(`--tag ${quote(tag)}`)
  if (options?.relink) parts.push('--relink')
  return parts.join(' ')
}

export function linkInstallServiceCommand(hub: string, spaceId: string, nodeId: string, options?: { harness?: string; tags?: string[] }): string {
  const parts = [`node ~/Downloads/meshonal-link.mjs install-service --hub ${quote(hub)} --space ${quote(spaceId)} --node ${quote(nodeId)}`]
  if (options?.harness) parts.push(`--harness ${quote(options.harness)}`)
  for (const tag of options?.tags ?? []) parts.push(`--tag ${quote(tag)}`)
  parts.push('--worktree')
  return parts.join(' ')
}

export function linkDownloadCommand(hub: string): string {
  return `mkdir -p ~/Downloads && curl -fL ${quote(hub + LINK_DOWNLOAD)} -o ~/Downloads/meshonal-link.mjs`
}

export function loopbackHub(hub: string): boolean {
  const hostname = new URL(hub).hostname
  return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127(?:\.\d+){3}$/.test(hostname) || hostname === '[::1]'
}

export const authDenied = (error: unknown): boolean => error instanceof ApiRequestError && (error.status === 401 || error.status === 403)

export function deviceError(error: unknown, operation: 'read' | 'link' | 'ssh' | 'reconnect' | 'revoke'): string {
  if (authDenied(error)) return operation === 'read' ? '当前身份无法查看设备。请确认你是此空间的成员。'
    : '操作被拒绝。请确认你已明确选择此空间的 Owner 身份，然后刷新页面。'
  if (error instanceof ApiRequestError) {
    if (error.status === 404) return operation === 'revoke' ? '设备已不存在，请刷新列表。' : '此空间或 Hub 的设备接口不可用。请检查空间和 Hub 版本。'
    if (error.status === 409) return operation === 'link' || operation === 'ssh' ? '此设备 ID 已被占用，请重新添加电脑。' : '设备当前无法操作。请刷新列表后重试。'
    if (error.status === 400 && operation === 'link') return 'Hub 无法登记这台电脑，请检查电脑名称、系统和 Hub 版本。'
    if (error.status === 400 && (operation === 'ssh' || operation === 'reconnect')) return error.message || 'SSH 配置不合法，请检查地址与远端项目目录。'
    if (error.status === 503 && (operation === 'ssh' || operation === 'reconnect')) return '当前 Hub 未启用 SSH 托管直连，请升级并重启 Hub。'
  }
  if (error instanceof Error && error.name === 'TimeoutError') return 'Hub 响应超时。请检查连接后重试。'
  return '无法完成请求。请检查 Hub 连接后重试。'
}
