import type { AgentQuota, DeviceAgentCapability, DeviceSetupTaskView } from '@meshonal/core'

export type { DeviceSetupTaskView }

export const deviceAgentNames = {
  'claude-code': 'Claude Code', codex: 'Codex', trae: 'TRAE CLI', dsh: 'DeepSeek Harness', pi: 'Pi',
  antigravity: 'Antigravity', opencode: 'OpenCode', 'gemini-cli': 'Gemini CLI', 'cursor-agent': 'Cursor Agent',
  'qwen-code': 'Qwen Code', 'kimi-cli': 'Kimi CLI', hermes: 'Hermes Agent', openclaw: 'OpenClaw', goose: 'Goose', copilot: 'GitHub Copilot',
} as const
export type LinkHarnessId = 'auto' | keyof typeof deviceAgentNames

export interface SshDeviceConfig {
  target: string
  port?: number
  projectDir: string
  concurrency?: number
  worktree?: boolean
}

export type SshConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped'

export interface ComputerDetails {
  displayName: string
  platform: 'mac' | 'linux'
  harness?: LinkHarnessId
  tags?: string[]
}

export interface DeviceSshRequest extends ComputerDetails {
  ssh: SshDeviceConfig
  nodeId?: string
}

export interface SpaceDevice extends Partial<Pick<ComputerDetails, 'displayName' | 'platform'>> {
  nodeId: string
  harness: string
  source: 'env' | 'link' | 'ssh'
  status: 'pending' | 'offline' | 'online'
  lastSeenAt?: string
  jobId?: string
  expiresAt?: string
  tags?: string[]
  agents?: DeviceAgentCapability[]
  maxConcurrency?: number
  activeJobs?: Array<{ id: string; harness: string }>
  workspaceModes?: Array<'shared' | 'worktree'>
  ssh?: SshDeviceConfig
  sshState?: SshConnectionState
  sshError?: string
  linkVersion?: string
  canSelfUpdate?: boolean
  updateAvailable?: boolean
  updateState?: 'idle' | 'pending' | 'failed'
  updateError?: string
  quota?: AgentQuota[]
  setupTasks?: DeviceSetupTaskView[]
  personal?: { mine: boolean; approved: boolean; allowedAgents: string[] }
}

export interface PersonalDeviceJob { id: string; nodeId: string; harness: string; status: 'queued' | 'running' | 'succeeded' | 'failed'; result?: string }

export interface SpaceDevices {
  spaceId: string
  hubLinkBuildId?: string
  devices: SpaceDevice[]
}

export type DeviceLinkRequest =
  | ComputerDetails
  | { nodeId: string; harness: LinkHarnessId; tags?: string[] }

export interface DeviceLink extends Partial<Pick<ComputerDetails, 'displayName' | 'platform'>> {
  nodeId: string
  harness: LinkHarnessId
  tags?: string[]
  code: string
  expiresAt: string
}

export interface ReconnectDeviceResponse {
  ok: true
  nodeId: string
  sshState: SshConnectionState
  sshError?: string
}

export interface UpdateDeviceResponse {
  nodeId: string
  status: 'queued' | 'already_latest' | 'offline' | 'reconnecting_ssh'
  buildId?: string
}

export interface UpdateAllDevicesResponse {
  buildId: string
  queued: string[]
  skipped: string[]
}
