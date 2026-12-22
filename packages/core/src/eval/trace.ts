import { randomUUID } from 'node:crypto'
import type { Proposal, RunExecutionTrace, StewardMessage } from '../api.js'
import type { Usage } from '../types.js'
import { addUsage } from '../insights/usage.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { estimateTokens } from '../util/tokens.js'

export type AgentTraceSource = 'workflow' | 'steward' | 'lead' | 'skill' | 'node' | 'eval'
export type AgentTraceSpanKind = 'llm' | 'tool' | 'node' | 'handoff' | 'eval'

export interface AgentTraceSpan {
  id: string
  parentId?: string
  kind: AgentTraceSpanKind
  name: string
  status: 'ok' | 'error' | 'running' | 'skipped' | 'unknown'
  startedAt: string
  endedAt?: string
  durationMs?: number
  model?: string
  harness?: string
  usage?: Usage
  input?: unknown
  output?: unknown
  error?: string
  attributes?: Record<string, unknown>
}

export interface AgentTraceScore {
  name: string
  value: number
  pass?: boolean
  layer?: 'deterministic' | 'trajectory' | 'rubric' | 'human'
  reason?: string
  at: string
}

export interface AgentTraceBottleneck {
  kind: string
  severity: 'info' | 'warn' | 'critical'
  summary: string
  nodeId?: string
}

export interface AgentTrace {
  traceId: string
  source: AgentTraceSource
  name: string
  status: 'ok' | 'error' | 'stopped' | 'running'
  startedAt: string
  endedAt?: string
  durationMs: number
  recipeKey?: string
  model?: string
  harness?: string
  usage: Usage
  usageEstimated?: boolean
  spans: AgentTraceSpan[]
  bottlenecks: AgentTraceBottleneck[]
  scores?: AgentTraceScore[]
  input?: unknown
  output?: unknown
  metadata?: Record<string, unknown>
}

export interface OtelSpanRecord {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: AgentTraceSpanKind
  startTimeUnixNano: string
  endTimeUnixNano: string
  status: { code: 'OK' | 'ERROR' | 'UNSET'; message?: string }
  attributes: Record<string, unknown>
}

const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0 })

const toUnixNano = (iso?: string): string => {
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? `${Math.max(0, Math.trunc(ms))}000000` : '0'
}

/** 将 Workflow 的 RunExecutionTrace 无损投影为平台统一 AgentTrace。 */
export function fromWorkflowTrace(
  trace: RunExecutionTrace,
  extra: { recipeKey?: string; workflowVersion?: string } = {},
): AgentTrace {
  const spans: AgentTraceSpan[] = []
  let usage = emptyUsage()

  for (const node of trace.nodes) {
    const nodeSpanId = `node:${node.nodeId}`
    spans.push({
      id: nodeSpanId,
      kind: 'node',
      name: `${node.nodeId} (${node.title})`,
      status: node.status === 'failed' || node.status === 'blocked' ? 'error'
        : node.status === 'skipped' ? 'skipped'
          : node.status === 'running' ? 'running' : node.status === 'succeeded' ? 'ok' : 'unknown',
      startedAt: node.startedAt ?? trace.startedAt,
      endedAt: node.endedAt,
      durationMs: node.activeMs || node.totalMs,
      error: node.error,
      attributes: {
        nodeId: node.nodeId,
        nodeKind: node.kind,
        role: node.role,
        stage: node.stage,
        waitMs: node.waitMs,
        fallbackCount: node.fallbackCount,
        reviewRounds: node.reviewRounds,
      },
    })

    for (const attempt of node.attempts) {
      for (const inv of attempt.invocations) {
        const invUsage: Usage | undefined = inv.tokens
          ? { inputTokens: inv.tokens.input, outputTokens: inv.tokens.output, cachedTokens: inv.tokens.cached, costUsd: inv.tokens.costUsd }
          : undefined
        if (invUsage) usage = addUsage(usage, invUsage)
        const invSpanId = `inv:${inv.id}`
        spans.push({
          id: invSpanId,
          parentId: nodeSpanId,
          kind: 'llm',
          name: `${inv.role}@${inv.harness}`,
          status: inv.outcome === 'ok' ? 'ok' : inv.outcome === 'error' ? 'error' : inv.endedAt ? 'unknown' : 'running',
          startedAt: inv.startedAt,
          endedAt: inv.endedAt,
          durationMs: inv.durationMs,
          model: inv.model,
          harness: inv.harness,
          usage: invUsage,
          input: inv.promptPreview,
          output: inv.assistantSummary,
          error: inv.error,
          attributes: {
            attempt: inv.attempt,
            fallbackIndex: inv.fallbackIndex,
            agentRole: inv.agentRole,
            checkpointId: inv.checkpointId,
            repair: inv.repair,
            contextPeak: inv.contextPeak,
          },
        })

        for (const [index, tool] of inv.toolSpans.entries()) {
          spans.push({
            id: `tool:${inv.id}:${tool.callId ?? index}`,
            parentId: invSpanId,
            kind: 'tool',
            name: tool.tool,
            status: tool.ok === true ? 'ok' : tool.ok === false ? 'error' : !inv.endedAt && !tool.endedAt ? 'running' : 'unknown',
            startedAt: tool.startedAt,
            endedAt: tool.endedAt,
            durationMs: tool.durationMs,
            input: tool.input,
            output: tool.output,
            attributes: { long: tool.long, seqStart: tool.seqStart, seqEnd: tool.seqEnd, callId: tool.callId },
          })
        }
      }
    }
  }

  for (const [index, handoff] of trace.handoffs.entries()) {
    spans.push({
      id: `handoff:${index}:${handoff.fromNodeId}->${handoff.toNodeId}`,
      kind: 'handoff',
      name: `${handoff.fromNodeId} -> ${handoff.toNodeId}`,
      status: handoff.status === 'blocked' ? 'error' : handoff.status === 'passed' ? 'ok' : 'unknown',
      startedAt: trace.startedAt,
      endedAt: trace.endedAt,
      attributes: {
        kind: handoff.kind,
        label: handoff.label,
        artifactCount: handoff.artifactCount,
        handoffStatus: handoff.status,
      },
    })
  }

  // 若 invocation 未汇总到完整 token，以 trace.totalTokens 作为输出兜底估算。
  const summed = usage.inputTokens + usage.outputTokens
  const usageEstimated = summed === 0 && trace.totalTokens > 0
  if (usageEstimated) usage = { inputTokens: trace.totalTokens, outputTokens: 0 }

  return {
    traceId: trace.runId,
    source: 'workflow',
    name: `${trace.workflowId}:${trace.requirementId}`,
    status: trace.status === 'failed' ? 'error' : trace.status === 'cancelled' ? 'stopped' : trace.status === 'succeeded' ? 'ok' : 'running',
    startedAt: trace.startedAt,
    endedAt: trace.endedAt,
    durationMs: trace.activeMs || trace.totalMs,
    recipeKey: extra.recipeKey,
    usage,
    usageEstimated: usageEstimated || undefined,
    spans,
    bottlenecks: trace.bottlenecks.map((b) => ({ kind: b.kind, severity: b.severity, summary: b.summary, nodeId: b.nodeId })),
    metadata: {
      runId: trace.runId,
      requirementId: trace.requirementId,
      workflowId: trace.workflowId,
      workflowVersion: extra.workflowVersion,
      totalMs: trace.totalMs,
      activeMs: trace.activeMs,
      waitMs: trace.waitMs,
      fallbackCount: trace.fallbackCount,
      toolCallCount: trace.toolCallCount,
    },
  }
}

export interface StewardLlmTurnRecord {
  round: number
  startedAt: string
  endedAt: string
  durationMs: number
  model?: string
  harness?: string
  usage?: Usage
  toolCalls: number
  stopReason?: string
}

export interface StewardTraceExtras {
  userText?: string
  userId?: string
  recipeKey?: string
  model?: string
  harness?: string
  startedAt?: string
  endedAt?: string
  durationMs?: number
  firstTokenMs?: number
  usage?: Usage
  llmTurns?: StewardLlmTurnRecord[]
  proposals?: Proposal[]
}

/** 计算管家单轮执行的配方指纹，用于区分不同提示词、工具集与模型版本。 */
export function stewardRecipeKey(input: {
  systemPromptHash: string
  toolNames: string[]
  model?: string
  harness?: string
  offline?: boolean
}): string {
  return sha256(canonicalJson({
    systemPromptHash: input.systemPromptHash,
    toolNames: [...input.toolNames].sort(),
    model: input.model ?? null,
    harness: input.harness ?? null,
    offline: Boolean(input.offline),
  })).slice(0, 16)
}

/** 将 Steward 管家消息及其工具/模型回合构建为统一 AgentTrace。 */
export function fromStewardMessage(message: StewardMessage, extra: StewardTraceExtras = {}): AgentTrace {
  const startedAt = extra.startedAt ?? message.at
  const endedAt = extra.endedAt ?? message.at
  const durationMs = extra.durationMs ?? message.durationMs ?? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt))
  const spans: AgentTraceSpan[] = []
  let usage = emptyUsage()
  let hasRealUsage = false

  if (extra.usage) {
    usage = addUsage(usage, extra.usage)
    hasRealUsage = (extra.usage.inputTokens + extra.usage.outputTokens) > 0
  } else if (message.usage) {
    usage = addUsage(usage, message.usage)
    hasRealUsage = (message.usage.inputTokens + message.usage.outputTokens) > 0
  }

  const hasAggregateUsage = hasRealUsage
  for (const turn of extra.llmTurns ?? []) {
    if (!hasAggregateUsage && turn.usage) {
      usage = addUsage(usage, turn.usage)
      if ((turn.usage.inputTokens + turn.usage.outputTokens) > 0) hasRealUsage = true
    }
    spans.push({
      id: `llm:${message.id}:${turn.round}`,
      kind: 'llm',
      name: `steward.llm.round-${turn.round}`,
      status: turn.stopReason === 'error' ? 'error' : 'ok',
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      durationMs: turn.durationMs,
      model: turn.model ?? extra.model,
      harness: turn.harness ?? extra.harness,
      usage: turn.usage,
      attributes: { round: turn.round, toolCalls: turn.toolCalls, stopReason: turn.stopReason },
    })
  }

  for (const tool of message.tools ?? []) {
    spans.push({
      id: `tool:${tool.id}`,
      kind: 'tool',
      name: tool.tool,
      status: tool.ok === true ? 'ok' : tool.ok === false ? 'error' : 'unknown',
      startedAt,
      endedAt,
      durationMs: tool.ms,
      input: tool.input,
      output: tool.summary ?? tool.output,
      error: tool.ok === false ? tool.summary : undefined,
    })
  }

  // 若模型端点未返回真实 usage 且非离线规则回复，按字符做保守估算并显式标明 usageEstimated。
  const usageEstimated = !hasRealUsage && !message.offline && Boolean(message.text || extra.userText)
  if (usageEstimated) {
    usage = {
      inputTokens: estimateTokens(extra.userText ?? ''),
      outputTokens: estimateTokens((message.text ?? '') + (message.thinking ?? '')),
    }
  }

  const bottlenecks: AgentTraceBottleneck[] = []
  const failedTools = (message.tools ?? []).filter((t) => t.ok === false)
  if (failedTools.length > 0) {
    bottlenecks.push({
      kind: 'tool_error',
      severity: failedTools.length >= 2 ? 'critical' : 'warn',
      summary: `${failedTools.length} 次工具调用失败（${failedTools.map((t) => t.tool).join('、')}）`,
    })
  }
  if (message.status === 'error') {
    bottlenecks.push({ kind: 'node_failed', severity: 'critical', summary: message.error ?? '管家回复失败' })
  }

  const scores: AgentTraceScore[] = []
  if (message.feedback) {
    scores.push({
      name: 'human_feedback',
      value: message.feedback.rating === 'up' ? 1 : 0,
      pass: message.feedback.rating === 'up',
      layer: 'human',
      reason: message.feedback.reason,
      at: message.feedback.at,
    })
  }

  return {
    traceId: message.traceId ?? `steward-${message.id}`,
    source: 'steward',
    name: `steward:${message.threadId}`,
    status: message.status === 'error' ? 'error' : message.status === 'stopped' ? 'stopped' : message.status === 'streaming' ? 'running' : 'ok',
    startedAt,
    endedAt,
    durationMs,
    recipeKey: extra.recipeKey ?? message.recipeKey,
    model: extra.model,
    harness: extra.harness ?? (message.offline ? 'offline' : 'steward'),
    usage,
    usageEstimated: usageEstimated || undefined,
    spans,
    bottlenecks,
    ...(scores.length ? { scores } : {}),
    input: { text: extra.userText, context: message.context, userId: extra.userId },
    output: {
      text: message.text,
      offline: message.offline,
      blocks: message.blocks,
      citations: message.citations,
      proposalIds: message.proposalIds,
      proposals: extra.proposals,
    },
    metadata: {
      threadId: message.threadId,
      messageId: message.id,
      offline: message.offline,
      firstTokenMs: extra.firstTokenMs,
      toolCount: message.tools?.length ?? 0,
      toolErrorCount: failedTools.length,
    },
  }
}

/** 导出符合 OTel GenAI 惯例的零依赖 Span 列表，便于对接外部观测平台。 */
export function exportOtelSpans(trace: AgentTrace): OtelSpanRecord[] {
  const rootId = sha256(trace.traceId).slice(0, 16)
  const traceHex = sha256(trace.traceId).slice(0, 32)
  const root: OtelSpanRecord = {
    traceId: traceHex,
    spanId: rootId,
    name: trace.name,
    kind: 'node',
    startTimeUnixNano: toUnixNano(trace.startedAt),
    endTimeUnixNano: toUnixNano(trace.endedAt ?? trace.startedAt),
    status: { code: trace.status === 'error' ? 'ERROR' : trace.status === 'ok' ? 'OK' : 'UNSET' },
    attributes: {
      'meshonal.source': trace.source,
      'meshonal.trace_id': trace.traceId,
      ...(trace.recipeKey ? { 'meshonal.recipe_key': trace.recipeKey } : {}),
      ...(trace.model ? { 'gen_ai.request.model': trace.model } : {}),
      'gen_ai.usage.input_tokens': trace.usage.inputTokens,
      'gen_ai.usage.output_tokens': trace.usage.outputTokens,
      ...(trace.usage.cachedTokens !== undefined ? { 'gen_ai.usage.cached_tokens': trace.usage.cachedTokens } : {}),
      ...(trace.usage.costUsd !== undefined ? { 'gen_ai.usage.cost_usd': trace.usage.costUsd } : {}),
    },
  }
  const spanIdOf = (id: string) => sha256(`${trace.traceId}:${id}`).slice(0, 16)
  const children: OtelSpanRecord[] = trace.spans.map((span) => ({
    traceId: traceHex,
    spanId: spanIdOf(span.id),
    parentSpanId: span.parentId ? spanIdOf(span.parentId) : rootId,
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: toUnixNano(span.startedAt),
    endTimeUnixNano: toUnixNano(span.endedAt ?? span.startedAt),
    status: { code: span.status === 'error' ? 'ERROR' : span.status === 'ok' ? 'OK' : 'UNSET', ...(span.error ? { message: span.error } : {}) },
    attributes: {
      'meshonal.span_kind': span.kind,
      ...(span.model ? { 'gen_ai.request.model': span.model } : {}),
      ...(span.harness ? { 'meshonal.harness': span.harness } : {}),
      ...(span.usage ? {
        'gen_ai.usage.input_tokens': span.usage.inputTokens,
        'gen_ai.usage.output_tokens': span.usage.outputTokens,
      } : {}),
      ...span.attributes,
    },
  }))
  return [root, ...children]
}

export function createSimpleTrace(input: {
  source: AgentTraceSource
  name: string
  status?: AgentTrace['status']
  startedAt?: string
  endedAt?: string
  durationMs?: number
  recipeKey?: string
  model?: string
  harness?: string
  usage?: Usage
  spans?: AgentTraceSpan[]
  bottlenecks?: AgentTraceBottleneck[]
  input?: unknown
  output?: unknown
  metadata?: Record<string, unknown>
}): AgentTrace {
  const now = new Date().toISOString()
  return {
    traceId: `trace-${randomUUID()}`,
    source: input.source,
    name: input.name,
    status: input.status ?? 'ok',
    startedAt: input.startedAt ?? now,
    endedAt: input.endedAt ?? now,
    durationMs: input.durationMs ?? 0,
    recipeKey: input.recipeKey,
    model: input.model,
    harness: input.harness,
    usage: input.usage ?? emptyUsage(),
    spans: input.spans ?? [],
    bottlenecks: input.bottlenecks ?? [],
    input: input.input,
    output: input.output,
    metadata: input.metadata,
  }
}
