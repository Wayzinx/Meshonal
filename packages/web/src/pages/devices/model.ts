import type { Viewer } from '@meshonal/core'
import type { LinkHarnessId, SshConnectionState } from '../../api/devices.js'
import { ApiRequestError } from '../../api/client.js'

export const LINK_DOWNLOAD = '/downloads/meshonal-link.mjs'
export const PLATFORM_LABEL = { mac: 'Mac', linux: 'Linux' } as const

export const LINK_HARNESS_OPTIONS: Array<{ value: LinkHarnessId; label: string; hint: string }> = [
  { value: 'auto', label: '自动发现全部 Agent（推荐）', hint: '自动扫描本机已安装的 Claude Code、Codex、Pi、Antigravity、OpenCode、Gemini CLI 等' },
  { value: 'claude-code', label: '仅 Claude Code', hint: '仅暴露本机已登录的 Claude Code CLI' },
  { value: 'codex', label: '仅 Codex', hint: '仅暴露本机已登录的 Codex CLI（经典单槽沙箱模式）' },
  { value: 'pi', label: '仅 Pi', hint: '仅暴露本机已配置的 Pi Coding Agent' },
  { value: 'antigravity', label: '仅 Antigravity (ACP)', hint: '通过纯 Node ACP 通道接入 Antigravity Agent' },
  { value: 'opencode', label: '仅 OpenCode', hint: '仅暴露本机 OpenCode CLI' },
  { value: 'gemini-cli', label: '仅 Gemini CLI', hint: '仅暴露本机 Gemini CLI' },
]

export const LINK_HARNESS_LABELS: Record<string, string> = {
  auto: '多 Agent 自动发现',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  'gemini-cli': 'Gemini CLI',
}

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
  return !mock && viewer?.member?.role === 'owner' && (explicitUser === undefined || viewer.id === explicitUser)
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

export function linkCommand(hub: string, spaceId: string, nodeId: string, options?: { harness?: string; tags?: string[] }): string {
  const parts = [`node ~/Downloads/meshonal-link.mjs --hub ${quote(hub)} --space ${quote(spaceId)} --node ${quote(nodeId)}`]
  if (options?.harness && options.harness !== 'codex') parts.push(`--harness ${quote(options.harness)}`)
  for (const tag of options?.tags ?? []) parts.push(`--tag ${quote(tag)}`)
  return parts.join(' ')
}

export function linkInstallServiceCommand(hub: string, spaceId: string, nodeId: string, options?: { harness?: string; tags?: string[] }): string {
  const parts = [`node ~/Downloads/meshonal-link.mjs install-service --hub ${quote(hub)} --space ${quote(spaceId)} --node ${quote(nodeId)}`]
  if (options?.harness && options.harness !== 'codex') parts.push(`--harness ${quote(options.harness)}`)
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
