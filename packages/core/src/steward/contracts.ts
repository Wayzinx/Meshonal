import type { Actor, ChatRequest, ChatResponse, DeviceAgentCapability, RoomMessage, HarnessEvent, ToolSpec } from '../types.js'
import type { ProjectStores } from '../interfaces.js'
import type { CommandRegistry } from '../commands/contracts.js'
import type { Risk, SpaceSummary, WorkflowDocument, WorkflowEdit, WorkflowSummary, StewardRuntime, StewardRuntimeChoice, StewardPrefs } from '../api.js'

export interface StewardDeviceInfo {
  nodeId: string
  displayName?: string
  platform?: 'mac' | 'linux'
  source: 'env' | 'link' | 'ssh'
  status: 'pending' | 'offline' | 'online'
  harness: string
  agents?: DeviceAgentCapability[]
  tags?: string[]
  maxConcurrency?: number
  activeJobs?: Array<{ id: string; harness: string }>
  workspaceModes?: Array<'shared' | 'worktree'>
  lastSeenAt?: string
  jobId?: string
  ssh?: { target: string; port?: number; projectDir: string; concurrency?: number; worktree?: boolean }
  sshState?: 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped'
  sshError?: string
}

export interface StewardDeviceJob {
  id: string
  nodeId: string
  harness: string
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  result?: string
  changedFiles?: string[]
}

export interface StewardDeviceDispatchInput {
  prompt: string
  harness: string
  nodeId?: string
  platform?: 'mac' | 'linux'
  tags?: string[]
  model?: string
  workspace?: 'shared' | 'worktree'
}

export interface StewardDeviceDispatchResult {
  jobId: string
  nodeId: string
  harness: string
  status: 'queued' | 'running' | 'succeeded' | 'failed'
}

export interface StewardSpaceDevices {
  list(): Promise<StewardDeviceInfo[]>
  jobs(): Promise<StewardDeviceJob[]>
  dispatch(input: StewardDeviceDispatchInput): Promise<StewardDeviceDispatchResult>
  cancel(jobId: string, reason: string): Promise<void>
}

export interface StewardSpace {
  id: string
  name: string
  dir: string
  stores: ProjectStores
  commands: CommandRegistry
  workflows: {
    list?(options?: { record?: boolean }): Promise<WorkflowSummary[]>
    get(id: string): Promise<WorkflowDocument>
    rollback(id: string, rev: string, by: Actor, reason: string): Promise<unknown>
  }
  devices?: StewardSpaceDevices
  postToLead(requirementId: string, text: string): Promise<string>
  onChat(requirementId: string, listener: (message: RoomMessage) => void): () => void
}
export interface StewardDeps {
  /** 当前共享会话的实际操作者，随这一轮异步调用传播。 */
  actingUser?(): string
  dataDir(userId: string): string
  spaces(): Promise<SpaceSummary[]>
  open(spaceId: string): Promise<StewardSpace>
  serverCommands?: CommandRegistry
  chat?: (request: ChatRequest, onToken?: (text: string) => void) => Promise<ChatResponse>
  runtimeChoices?: (prefs: StewardPrefs) => Promise<StewardRuntimeChoice[]>
  resolveRuntime?: (prefs: StewardPrefs, runtime?: StewardRuntime) => Promise<{
    chat?: StewardDeps['chat']
    model?: string
    run?: (turn: {
      threadId: string
      messages: ChatRequest['messages']
      specs: ToolSpec[]
      call(name: string, input: Record<string, unknown>): Promise<unknown>
      onEvent(event: HarnessEvent): void
      /** 人点了停止：harness 进程要随之结束。 */
      signal: AbortSignal
    }) => Promise<string>
  }>
  now?: () => Date
  extraRisks?: (space: StewardSpace) => Promise<Array<Omit<Risk, 'state'> | Risk>>
  applyWorkflowEdits?: (
    source: string,
    edits: WorkflowEdit[],
  ) => { source: string; diagnostics?: Array<{ severity: string; message: string }> }
  systemPrompt?: string
  leadTimeoutMs?: number
}
export class StewardError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
export const stewardActor: Actor = { type: 'agent', role: 'steward', harness: 'steward' }
export const timestamp = (deps: StewardDeps) => (deps.now?.() ?? new Date()).toISOString()
export function stewardUserId(id: string): string {
  if (
    typeof id !== 'string' ||
    !id.trim() ||
    id === '.' ||
    id === '..' ||
    /[\u0000-\u001f/\\]/.test(id) ||
    id.length > 160
  ) {
    throw new StewardError(400, '用户标识不合法，请使用不含路径分隔符的用户名称')
  }
  return id
}
export function stewardId(id: string): string {
  if (
    typeof id !== 'string' ||
    !/^[\p{L}\p{N}_@.-]+$/u.test(id) ||
    id === '.' ||
    id === '..' ||
    id.length > 160
  ) {
    throw new StewardError(400, '标识不合法，请使用不含路径分隔符的名称')
  }
  return id
}
