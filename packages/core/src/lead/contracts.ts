import type { CommandRegistry } from '../commands/contracts.js'
import type { RouteInput } from '../route/index.js'
import type { LeadPresence, RoomMessage, RouteDecision, WorkflowSnapshot } from '../types.js'
import type { Engine, ProjectStores } from '../interfaces.js'
import type { Actor, AgentProfile, HarnessAdapter, LeadActionResult, RunState, WorkflowDefinition } from '../types.js'
import type { RunSummary, WorkflowDocument, WorkflowSourceRequest } from '../api.js'

export interface LeadWorkflowAccess {
  list?(): Promise<Array<{ id: string; snapshot: WorkflowSnapshot }>>
  load(id: string): Promise<WorkflowDefinition>
  get(id: string): Promise<Pick<WorkflowDocument, 'rev' | 'source'>>
  replaceSource(id: string, request: WorkflowSourceRequest & { author: Actor; onBehalfOf: Actor }): Promise<unknown>
}

export interface LeadRuntimeOptions {
  stores: ProjectStores
  harnesses: Record<string, HarnessAdapter>
  profiles: Record<string, AgentProfile>
  engineFactory(deps: { stores: ProjectStores; profiles: Record<string, AgentProfile>; harnesses: Record<string, HarnessAdapter> }): Engine
  workflows?: LeadWorkflowAccess
  instructions?: string
  commands?: CommandRegistry
  route?: (input: RouteInput) => Promise<RouteDecision>
  routeModel?: RouteInput['model']
  onPresence?: (requirementId: string, presence: LeadPresence) => void | Promise<void>
  /** 人工回答 Lead 发起的待办后自动触发下一轮 Lead 推进回合（默认 false，serve 真实模型环境开启）。 */
  autoContinueOnAttention?: boolean
  /** 非 Lead 运行收尾时回调，供 GoalDriver 持续推进与 RSI 卡点挖掘挂接。 */
  onRunSettled?: (state: RunState) => void | Promise<void>
  requestStewardReview?(request: LeadStewardReview): Promise<void>
}

export interface LeadStewardReview {
  requirementId: string
  leadRunId: string
  request: RoomMessage
  text: string
  runId?: string
}

export type TaskRunState = RunState & Pick<RunSummary, 'kind' | 'origin'>
export interface LeadTurnResult { run: TaskRunState; results: LeadActionResult[] }
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** Lead 回合失败，原因已经发到群里：调用方看到 reported 就不要再写一条失败消息。 */
export class LeadTurnError extends Error {
  readonly reported = true
  /** retryAt：厂商给的恢复时刻（epoch ms），Goal-Drive 据此熔断到点再续跑。 */
  constructor(message: string, readonly envKind?: string, readonly retryAt?: number) { super(message) }
}
