/** Hub 这台机器上的 agent 安装与登录（docs/design/42）；与 packages/server/src/agent-setup.ts 的响应一致。 */
export type AgentSetupState = 'ready' | 'auth_unknown' | 'missing' | 'needs_login' | 'installing' | 'error'

export interface AgentInstallJob {
  id: string
  harness: string
  command: string
  status: 'running' | 'succeeded' | 'failed'
  log: string[]
  startedAt: string
  endedAt?: string
  version?: string
  error?: string
}

export interface AgentSetupInfo {
  harness: string
  displayName: string
  state: AgentSetupState
  reason?: string
  install?: { kind: 'npm' | 'script' | 'uv'; command: string }
  manual?: string
  keys: Array<{ env: string; label: string; present: boolean }>
  login?: { command: string; hint: string }
  job?: AgentInstallJob
}

export interface AgentSetupView {
  machine: { id: 'hub'; name: string; platform: string }
  agentsDir: string
  agents: AgentSetupInfo[]
}
