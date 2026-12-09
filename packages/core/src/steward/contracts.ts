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
/** 设备会话的一轮（docs/design/46 §6）：history 是这条提问之前的消息，Agent 续不上原会话时用它补前文。 */
export interface StewardDirectTurn {
  threadId: string
  text: string
  history: import('../api.js').StewardMessage[]
  attachments?: Array<{ name: string; content: string }>
  onEvent(event: HarnessEvent): void
  /** 人点了停止：取消设备上的作业。 */
  signal: AbortSignal
}

export interface StewardDeps {
  /** 当前共享会话的实际操作者，随这一轮异步调用传播。 */
  actingUser?(): string
  /** 在指定操作者身份下运行后台异步回调（如空间总管收到 Lead 异步回执后刷新/续说）。 */
  runAs?<T>(userId: string, fn: () => Promise<T>): Promise<T>
  dataDir(userId: string): string
  spaces(): Promise<SpaceSummary[]>
  open(spaceId: string): Promise<StewardSpace>
  serverCommands?: CommandRegistry
  chat?: (request: ChatRequest, onToken?: (text: string) => void) => Promise<ChatResponse>
  runtimeChoices?: (prefs: StewardPrefs) => Promise<StewardRuntimeChoice[]>
  resolveRuntime?: (prefs: StewardPrefs, runtime?: StewardRuntime) => Promise<{
    chat?: StewardDeps['chat']
    model?: string
    /** 设备会话（runtime.device）：这一轮不经管家，原话交给设备上的 Agent；返回它的最终回复，footnote 附在回复后（例如改了哪些文件）。 */
    direct?: (turn: StewardDirectTurn) => Promise<{ text: string; model?: string; footnote?: string }>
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
  /**
   * 以谁的身份出现（docs/design/46 §2）：space 是空间成员共享的总管，personal 是个人的管家（缺省）。
   * 只决定自称和文案；看得到哪些空间仍由 spaces() / open() 决定。
   */
  identity?: 'space' | 'personal'
}
/** 提示词和文案里的称呼（docs/design/46 §2）。 */
export const stewardName = (deps: Pick<StewardDeps, 'identity'>): '总管' | '管家' => (deps.identity === 'space' ? '总管' : '管家')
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
