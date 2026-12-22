import type { AgentQuota, DeviceAgentCapability, DeviceDir, DeviceGrantScope, DeviceSetupTaskView } from '@meshonal/core'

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

/** 在设备上装 Agent、登录、下发密钥、重新探测（docs/design/42 §6）：空间设备和「我的设备」同一套，只是地址不同。 */
export interface DeviceSetupApi {
  installDeviceAgent?(nodeId: string, harness: string, reason: string, signal?: AbortSignal): Promise<DeviceSetupTaskView>
  setDeviceAgentKey?(nodeId: string, harness: string, env: string, value: string | null, reason: string, signal?: AbortSignal): Promise<DeviceSetupTaskView>
  loginDeviceAgent?(nodeId: string, harness: string, reason: string, signal?: AbortSignal): Promise<DeviceSetupTaskView>
  probeDeviceAgent?(nodeId: string, harness: string, options?: { listModels?: boolean }, signal?: AbortSignal): Promise<DeviceSetupTaskView>
  deviceSetupTask?(nodeId: string, taskId: string, signal?: AbortSignal): Promise<DeviceSetupTaskView>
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
  dirs?: DeviceDir[]
  /** 机主借给这个空间的；登录、安装、升级都归机主管（docs/design/43 第二阶段）。 */
  lent?: { by: string; scope: DeviceGrantScope; dir?: string; activeCount: number }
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
