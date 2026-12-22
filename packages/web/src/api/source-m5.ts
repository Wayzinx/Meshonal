import type {
  RoomMessage,
  ArtifactContent,
  DefectDetail,
  DefectMergeSuggestion,
  DefectUpdateRequest,
  EvalCase,
  EvalSampleRequest,
  GuidedReviewGuide,
  MissDecisionRequest,
  NodeChanges,
  RunDelivery,
  Observation,
  QualityStatus,
  RewindPreview,
  RewindRequest,
  RewindResult,
  RsiEvolutionRecord,
  RsiQuickActionKind,
  RsiSnapshot,
  RunExecutionTrace,
  RunTimeline,
  SnapshotManifest,
  StewardDelegation,
} from '@meshonal/core'

/** 回退执行时 token 与当前状态不符（409）：预览之后状态变了，需要重新预览。 */
export class RewindConflictError extends Error {
  constructor(message = '预览之后状态变了') {
    super(message)
  }
}

/** 缺陷编辑时 baseRevision 不一致（409）：别人刚改过。 */
export class RevisionConflictError extends Error {
  constructor(message = '别人刚改过这条缺陷') {
    super(message)
  }
}

export type NodeSessionStreamEvent =
  | { type: 'snapshot'; thread: import('@meshonal/core').NodeSessionThreadView }
  | { type: 'turn'; turn: import('@meshonal/core').NodeFollowupTurn }
  | { type: 'done'; turnId: string; status: import('@meshonal/core').NodeFollowupStatus }

export type NodeTerminalStreamEvent =
  | { type: 'snapshot'; terminal: import('@meshonal/core').NodeTerminalView }
  | { type: 'output'; paneId: string; data: string }
  | { type: 'prompt'; paneId: string; prompt: import('@meshonal/core').TerminalMenuPrompt | null }
  | { type: 'exit'; paneId: string; exitCode: number | null }

export interface NodeTerminalConnection {
  sendInput(data: string, promptChoice?: string): void
  resize(cols: number, rows: number): void
  close(): void
}

/** M5 接口：运行透明与回退（docs/design/26）、归因可信度（docs/design/21）。路由见 packages/core/src/api.ts 顶部的接口表。 */
export interface M5Source {
  runSessions(runId: string): Promise<import('@meshonal/core').RunAgentSessionSummary[]>
  nodeSession(runId: string, nodeId: string): Promise<import('@meshonal/core').NodeSessionTurn | null>
  postNodeSession(runId: string, nodeId: string, token: string, input: import('@meshonal/core').NodeSessionInput): Promise<{ seq: number }>
  nodeSessionThread(runId: string, nodeId: string): Promise<import('@meshonal/core').NodeSessionThreadView>
  postNodeFollowup(
    runId: string,
    nodeId: string,
    body: {
      text: string
      mode?: import('@meshonal/core').NodeFollowupMode
      freshSession?: boolean
      images?: import('@meshonal/core').NodeFollowupImageUpload[]
    },
  ): Promise<{ turn: import('@meshonal/core').NodeFollowupTurn }>
  nodeFollowupImageHref(runId: string, nodeId: string, turnId: string, imageId: string): string
  stopNodeFollowup(runId: string, nodeId: string, turnId: string): Promise<{ stopped: boolean }>
  subscribeNodeSession(runId: string, nodeId: string, onEvent: (event: NodeSessionStreamEvent) => void): () => void
  nodeTerminal(runId: string, nodeId: string): Promise<import('@meshonal/core').NodeTerminalView | null>
  startNodeTerminal(
    runId: string,
    nodeId: string,
    body?: { mode?: 'shell' | 'resume'; cols?: number; rows?: number; restart?: boolean },
  ): Promise<import('@meshonal/core').NodeTerminalView>
  writeNodeTerminal(runId: string, nodeId: string, body: { paneId?: string; data: string; promptChoice?: string }): Promise<{ ok: true }>
  resizeNodeTerminal(runId: string, nodeId: string, body: { paneId?: string; cols: number; rows: number }): Promise<{ cols: number; rows: number }>
  closeNodeTerminal(runId: string, nodeId: string, paneId?: string): Promise<{ closed: boolean }>
  connectNodeTerminal(
    runId: string,
    nodeId: string,
    paneId: string,
    onEvent: (event: NodeTerminalStreamEvent) => void,
    onStatus?: (status: 'ws' | 'sse' | 'closed') => void,
  ): NodeTerminalConnection
  // ---- 运行透明与回退
  timeline(runId: string): Promise<RunTimeline>
  runTrace(runId: string): Promise<RunExecutionTrace>
  runTraceAI(runId: string, nodeId?: string): Promise<import('@meshonal/core').AiTraceProjection>
  runTraceOtel(runId: string): Promise<{ traceId: string; spans: import('@meshonal/core').OtelSpanRecord[] }>
  nodeChanges(runId: string, nodeId: string): Promise<NodeChanges>
  /** 运行做出来的东西：集成分支、是否已合进默认分支、能直接打开的网页；没有集成工作树时为 null。 */
  runDelivery(runId: string): Promise<RunDelivery | null>
  /** 交付回执的正文；缺条件时抛错说明缺什么。 */
  runReceipt(runId: string): Promise<{ markdown: string }>
  /** 统一 diff；不给 path 为整个节点。 */
  nodeDiff(runId: string, nodeId: string, path?: string): Promise<{ patch: string }>
  guidedReview(runId: string, nodeId: string, opts?: { force?: boolean }): Promise<GuidedReviewGuide>
  rewindPreview(runId: string, nodeId: string): Promise<RewindPreview>
  /** token 不符时抛 RewindConflictError。 */
  rewind(runId: string, nodeId: string, body: RewindRequest): Promise<RewindResult>
  /** 管家转达重发：只允许 uncertain / expired。 */
  resendDelegation(messageId: string, reason: string): Promise<StewardDelegation>
  /** 群聊任务卡重发：只允许 receipt 为 uncertain / expired；返回新的 task 消息。 */
  resendRoomTask(requirementId: string, messageId: string, reason: string): Promise<RoomMessage>

  // ---- 归因可信度
  snapshot(runId: string, checkpointId: string): Promise<SnapshotManifest>
  snapshotFile(runId: string, checkpointId: string, path: string): Promise<ArtifactContent>
  observations(requirementId: string, opts?: { source?: string; run?: string }): Promise<Observation[]>
  /** baseRevision 不一致时抛 RevisionConflictError。 */
  updateDefect(requirementId: string, defectId: string, body: DefectUpdateRequest): Promise<DefectDetail>
  mergeSuggestions(requirementId: string): Promise<DefectMergeSuggestion[]>
  decideMerge(requirementId: string, suggestionId: string, body: { decision: 'accept' | 'reject' | 'undo'; reason: string }): Promise<DefectMergeSuggestion>
  decideMiss(requirementId: string, defectId: string, checkpointId: string, body: MissDecisionRequest): Promise<DefectDetail>
  createEvalSample(body: EvalSampleRequest): Promise<EvalCase>
  retireEvalSample(caseId: string, reason: string): Promise<EvalCase>
  qualityStatus(): Promise<QualityStatus>
  syncQuality(body: { runId?: string; reason: string }): Promise<QualityStatus>
  repairQuality(reason: string): Promise<QualityStatus>
  rsiReport(): Promise<RsiSnapshot>
  runRsiAction(kind: RsiQuickActionKind): Promise<{ record: RsiEvolutionRecord; snapshot: RsiSnapshot }>
}
