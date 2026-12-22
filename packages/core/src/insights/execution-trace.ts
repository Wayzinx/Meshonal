import type {
  AttentionTraceContext,
  AttentionTraceStep,
  BottleneckKind,
  RunExecutionTrace,
  TimelineIdleGap,
  TraceAttempt,
  TraceBottleneck,
  TraceHandoff,
  TraceInvocation,
  TraceNode,
  TraceSignal,
  TraceToolSpan,
} from '../api.js'
import type { AttentionItem } from '../interfaces.js'
import type { RunGraphNode } from '../store/run-graph.js'
import type {
  ArtifactRef,
  DispatchDecision,
  EventEnvelope,
  EventPayloads,
  InvocationStart,
  RunState,
  WorkflowSnapshot,
} from '../types.js'
import { plainSummary } from '../engine/completion.js'
import { sessionWaitPhase } from '../engine/session-wait.js'
import { normalizeHarnessMessage } from './harness-message.js'
import { buildRunGraph } from './graph.js'
import { orderedEvents } from './usage.js'

const LONG_STEP_MS = 15_000
const IDLE_GAP_MIN_MS = 120_000
const HUMAN_WAIT_WARN_MS = 5 * 60_000
const DISPATCH_WAIT_WARN_MS = 5 * 60_000
const SEVERITY_RANK: Record<TraceBottleneck['severity'], number> = { critical: 3, warn: 2, info: 1 }
const HOLLOW_PATTERN = /BLOCKED_NOT_EXECUTED|执行\s*0|executed["']?\s*[:=]\s*0|范围未封口|未运行\s*runner|人工执行范围未确认/i

function parseMs(ts?: string): number | undefined {
  if (!ts) return undefined
  const value = Date.parse(ts)
  return Number.isFinite(value) ? value : undefined
}

function clampDuration(start?: string, end?: string, fallbackEnd?: number): number {
  const a = parseMs(start)
  const b = parseMs(end) ?? fallbackEnd
  if (a === undefined || b === undefined) return 0
  return Math.max(0, b - a)
}

function fmtShortDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const remS = s % 60
  if (m < 60) return remS ? `${m}m ${remS}s` : `${m}m`
  const h = Math.floor(m / 60)
  const remM = m % 60
  return remM ? `${h}h ${remM}m` : `${h}h`
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const valid = intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((x, y) => x[0] - y[0])
  if (!valid.length) return []
  const merged: Array<[number, number]> = [valid[0]!]
  for (let i = 1; i < valid.length; i++) {
    const [a, b] = valid[i]!
    const last = merged[merged.length - 1]!
    if (a <= last[1]) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
  }
  return merged
}

/** loop / subflow 只是容器：真正干活的是里面的节点，容器自己的起止会把等人和中断的时间也算成执行。 */
export const isContainer = (kind: string): boolean => kind === 'loop' || kind === 'subflow'

export function computeIdleGaps(
  runStart: string,
  runEnd: string | undefined,
  activeIntervals: Array<[number, number]>,
  waitIntervals: Array<{ start: number; end: number; nodeId?: string }>,
  now = Date.now(),
  queueIntervals: Array<{ start: number; end: number; nodeId?: string }> = [],
): TimelineIdleGap[] {
  const t0 = parseMs(runStart)
  const t1 = parseMs(runEnd) ?? now
  if (t0 === undefined || t1 <= t0) return []
  const mergedActive = mergeIntervals(activeIntervals.map(([a, b]) => [Math.max(t0, a), Math.min(t1, b)]))
  const gaps: TimelineIdleGap[] = []
  let cursor = t0
  const pushGap = (a: number, b: number) => {
    if (b - a < IDLE_GAP_MIN_MS) return
    const covers = (w: { start: number; end: number }) => Math.min(w.end, b) - Math.max(w.start, a) >= (b - a) * 0.4
    const waitMatch = waitIntervals.find(covers)
    const match = waitMatch ?? queueIntervals.find(covers)
    gaps.push({
      start: new Date(a).toISOString(),
      end: new Date(b).toISOString(),
      durationMs: b - a,
      reason: waitMatch ? 'human_wait' : match ? 'dispatch_wait' : 'idle',
      ...(match?.nodeId ? { nodeId: match.nodeId } : {}),
    })
  }
  for (const [a, b] of mergedActive) {
    if (a > cursor) pushGap(cursor, a)
    cursor = Math.max(cursor, b)
  }
  if (t1 > cursor) pushGap(cursor, t1)
  return gaps
}

/** 主选没被排除、只是分数不如它。没有派活记录的旧运行一律按故障切换算。 */
const rankedChoice = (decision?: DispatchDecision): boolean =>
  decision !== undefined && decision.position > 0 && !decision.candidates.find((item) => item.position === 0)?.excluded

function firstLine(text?: string, max = 140): string | undefined {
  if (!text) return undefined
  const line = text.trim().split('\n').find((item) => item.trim())?.trim()
  if (!line) return undefined
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function checkpointMeta(events: EventEnvelope[]): Map<string, { role: string; subject: string; round?: number; revision?: number }> {
  const map = new Map<string, { role: string; subject: string; round?: number; revision?: number }>()
  for (const event of events) {
    if (event.type !== 'checkpoint.scheduled') continue
    const data = event.data as EventPayloads['checkpoint.scheduled']
    map.set(data.id, { role: data.role, subject: data.subject, round: data.round, revision: data.revision })
  }
  return map
}

export function buildExecutionTrace(
  state: RunState,
  rawEvents: EventEnvelope[],
  snapshot: WorkflowSnapshot,
  records: RunGraphNode[] = [],
  now = Date.now(),
): RunExecutionTrace {
  const events = orderedEvents(rawEvents.filter((event) => event.runId === state.runId))
  const graph = buildRunGraph(snapshot, state, records)
  const checkpoints = checkpointMeta(events)
  const runEndMs = parseMs(state.endedAt) ?? now
  const runStartMs = parseMs(state.startedAt) ?? runEndMs
  const totalMs = Math.max(0, runEndMs - runStartMs)

  const eventsByNode = new Map<string, EventEnvelope[]>()
  for (const event of events) {
    if (!event.nodeId) continue
    const bucket = eventsByNode.get(event.nodeId) ?? []
    bucket.push(event)
    eventsByNode.set(event.nodeId, bucket)
  }

  const allActiveIntervals: Array<[number, number]> = []
  const allWaitIntervals: Array<{ start: number; end: number; nodeId?: string }> = []
  const allQueueIntervals: typeof allWaitIntervals = []
  const allBottlenecks: TraceBottleneck[] = []
  const traceNodes: TraceNode[] = []
  const activeByNode = new Map<string, Array<[number, number]>>()

  for (const gNode of graph.nodes) {
    const nodeEvents = eventsByNode.get(gNode.id) ?? []
    const ownActive: Array<[number, number]> = []
    activeByNode.set(gNode.id, ownActive)
    const ran = (from: number, to: number) => {
      ownActive.push([from, to])
      if (!isContainer(gNode.kind)) allActiveIntervals.push([from, to])
    }
    const runtime = state.nodes[gNode.id]
    const attemptsMap = new Map<number, TraceAttempt>()
    const ensureAttempt = (attemptNum: number, startedAt?: string): TraceAttempt => {
      let attempt = attemptsMap.get(attemptNum)
      if (!attempt) {
        attempt = { attempt: attemptNum, startedAt, status: 'running', invocations: [], signals: [] }
        attemptsMap.set(attemptNum, attempt)
      }
      return attempt
    }

    let currentAttemptNum = 1
    let activeInvocation: TraceInvocation | undefined
    const invocationById = new Map<string, TraceInvocation>()
    const openTools = new Map<string, TraceToolSpan>()
    let dialogueWaiting = false
    let openWaitStart: number | undefined
    let openRunStart: number | undefined
    let openQueueStart: number | undefined
    let decision: DispatchDecision | undefined
    let nodeWaitMs = 0
    let nodeActiveMs = 0
    let nodeFallbackCount = 0
    let nodeToolCalls = 0
    let nodeLongSteps = 0
    let nodeTokens = 0
    let lastContext: { totalTokens: number; budgetTokens: number; itemCount: number } | undefined
    let guardViolations = 0
    let outputRepairs = 0
    let compactions = 0
    let retrySuppressedReason: string | undefined
    let reviewExhausted = false
    let maxReviewRound = runtime?.round ?? 0
    let peakContextRatio = 0
    let lastEventMs = 0

    const ownerOf = (event: EventEnvelope) => event.actor.type === 'agent' && event.actor.invocationId ? invocationById.get(event.actor.invocationId) : activeInvocation
    const pushSignal = (signal: TraceSignal) => {
      if (activeInvocation) activeInvocation.signals.push(signal)
      else ensureAttempt(currentAttemptNum).signals.push(signal)
    }

    for (const event of nodeEvents) {
      const eventMs = parseMs(event.ts) ?? runEndMs
      switch (event.type) {
        case 'node.started': {
          const data = event.data as EventPayloads['node.started']
          currentAttemptNum = Math.max(1, data.attempt ?? 1)
          const att = ensureAttempt(currentAttemptNum, event.ts)
          att.startedAt ??= event.ts
          att.status = 'running'
          // 上一次没有收尾就又开始：进程中途没了，只算到它最后一次有动静的时候
          if (openRunStart !== undefined && lastEventMs > openRunStart) {
            ran(openRunStart, lastEventMs)
            nodeActiveMs += lastEventMs - openRunStart
          }
          openRunStart = eventMs
          break
        }
        case 'node.finished': {
          const data = event.data as EventPayloads['node.finished']
          const att = ensureAttempt(currentAttemptNum)
          att.endedAt = event.ts
          att.durationMs = clampDuration(att.startedAt, event.ts, runEndMs)
          att.status = data.status
          if (openRunStart !== undefined) {
            ran(openRunStart, eventMs)
            nodeActiveMs += Math.max(0, eventMs - openRunStart)
            openRunStart = undefined
          }
          if (openWaitStart !== undefined) {
            allWaitIntervals.push({ start: openWaitStart, end: eventMs, nodeId: gNode.id })
            nodeWaitMs += Math.max(0, eventMs - openWaitStart)
            openWaitStart = undefined
          }
          break
        }
        case 'node.failed': {
          const data = event.data as EventPayloads['node.failed']
          const att = ensureAttempt(data.attempt ?? currentAttemptNum)
          att.endedAt = event.ts
          att.durationMs = clampDuration(att.startedAt, event.ts, runEndMs)
          att.status = 'failed'
          att.error = data.error
          if (openRunStart !== undefined) {
            ran(openRunStart, eventMs)
            nodeActiveMs += Math.max(0, eventMs - openRunStart)
            openRunStart = undefined
          }
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'error', tone: 'error', title: `执行失败（第 ${att.attempt} 次）`, detail: data.error })
          break
        }
        // 等名额、等额度恢复时没在干活，不算进执行时长
        case 'dispatch.waiting': {
          const data = event.data as EventPayloads['dispatch.waiting']
          if (openRunStart !== undefined) {
            ran(openRunStart, eventMs)
            nodeActiveMs += Math.max(0, eventMs - openRunStart)
            openRunStart = undefined
          }
          openQueueStart ??= eventMs
          // 排队是常事，等恢复才值得单独说
          if (data.kind === 'recovery') pushSignal({ seq: event.seq, ts: event.ts, kind: 'fallback', tone: 'warn', title: `等恢复：${data.reason}` })
          break
        }
        case 'dispatch.decided': {
          decision = event.data as EventPayloads['dispatch.decided']
          if (openQueueStart === undefined) break
          allQueueIntervals.push({ start: openQueueStart, end: eventMs, nodeId: gNode.id })
          openQueueStart = undefined
          openRunStart = eventMs
          break
        }
        case 'human.requested': {
          const data = event.data as EventPayloads['human.requested']
          if (openRunStart !== undefined) {
            ran(openRunStart, eventMs)
            nodeActiveMs += Math.max(0, eventMs - openRunStart)
            openRunStart = undefined
          }
          openWaitStart = eventMs
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'human', tone: 'warn', title: `等待人工处理（${data.form}）`, detail: firstLine(data.ask, 180) })
          break
        }
        case 'human.answered': {
          const data = event.data as EventPayloads['human.answered']
          if (openWaitStart !== undefined) {
            allWaitIntervals.push({ start: openWaitStart, end: eventMs, nodeId: gNode.id })
            nodeWaitMs += Math.max(0, eventMs - openWaitStart)
            openWaitStart = undefined
          }
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'human', tone: 'ok', title: `人工已处理：${data.decision ?? '已回答'}`, detail: data.answer })
          break
        }
        case 'human.handed_back': {
          const data = event.data as EventPayloads['human.handed_back']
          if (openWaitStart !== undefined) {
            allWaitIntervals.push({ start: openWaitStart, end: eventMs, nodeId: gNode.id })
            nodeWaitMs += Math.max(0, eventMs - openWaitStart)
            openWaitStart = undefined
          }
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'human', tone: 'warn', title: '超时按假设交还继续', detail: data.assumption })
          break
        }
        case 'context.assembled': {
          const data = event.data as EventPayloads['context.assembled']
          lastContext = { totalTokens: data.totalTokens, budgetTokens: data.budgetTokens, itemCount: data.items.length }
          break
        }
        case 'context.compacted': {
          const data = event.data as EventPayloads['context.compacted']
          compactions++
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'compaction', tone: 'warn', title: `上下文压缩 ${Math.round(data.beforeTokens / 1000)}k → ${Math.round(data.afterTokens / 1000)}k`, detail: data.summary })
          break
        }
        case 'invocation.started': {
          const data = event.data as InvocationStart
          currentAttemptNum = Math.max(1, data.attempt ?? currentAttemptNum)
          const att = ensureAttempt(currentAttemptNum, event.ts)
          const cp = data.checkpointId ? checkpoints.get(data.checkpointId) : undefined
          if (cp?.round && cp.round > maxReviewRound) maxReviewRound = cp.round
          // 主选能用、只是按分数选了别的，不算出故障换人；修正追问也不是又换了一次
          const failover = data.fallbackIndex > 0 && !data.repair && !rankedChoice(decision)
          if (failover) nodeFallbackCount++
          const inv: TraceInvocation = {
            id: data.id,
            attempt: currentAttemptNum,
            fallbackIndex: data.fallbackIndex,
            role: cp?.role ?? data.role,
            agentRole: data.agentRole,
            checkpointId: data.checkpointId,
            round: cp?.round,
            harness: data.harness,
            provider: data.provider,
            model: data.model?.reported ?? data.model?.resolved ?? data.model?.requested,
            startedAt: event.ts,
            repair: data.repair,
            ...(decision ? { dispatch: decision } : {}),
            promptTokens: lastContext?.totalTokens,
            promptItemCount: lastContext?.itemCount,
            toolSpans: [],
            messages: [],
            signals: [],
          }
          att.invocations.push(inv)
          invocationById.set(inv.id, inv)
          activeInvocation = inv
          if (failover) {
            inv.signals.push({ seq: event.seq, ts: event.ts, kind: 'fallback', tone: 'warn', title: `切至备用 Harness #${data.fallbackIndex}：${data.harness}` })
          }
          break
        }
        case 'harness.started': {
          const data = event.data as EventPayloads['harness.started']
          const inv = ownerOf(event)
          if (inv) {
            if (data.model) inv.model = data.model
            if (data.contextWindow) inv.contextWindow = data.contextWindow
          }
          break
        }
        case 'invocation.finished': {
          const data = event.data as EventPayloads['invocation.finished']
          const inv = invocationById.get(data.id)
          if (inv) {
            inv.endedAt = event.ts
            inv.durationMs = data.durationMs ?? clampDuration(inv.startedAt, event.ts, runEndMs)
            inv.outcome = data.outcome
            if (data.error) inv.error = data.error
            if (data.reported?.model) inv.model = data.reported.model
            if (data.usage) {
              inv.tokens = { input: data.usage.inputTokens, output: data.usage.outputTokens, cached: data.usage.cachedTokens, costUsd: data.usage.costUsd }
            }
            const s = parseMs(inv.startedAt)
            const e = parseMs(inv.endedAt)
            if (s !== undefined && e !== undefined && e > s) ran(s, e)
            if (data.outcome === 'error' && data.error) {
              inv.signals.push({ seq: event.seq, ts: event.ts, kind: 'error', tone: 'error', title: `调用失败（${inv.harness}）`, detail: firstLine(data.error, 200) })
            }
          }
          // 调用结束不是工具结束回执。保留开始事件，不虚构结束时间、成功状态或耗时。
          for (const span of inv?.toolSpans ?? []) if (span.seqEnd === undefined) {
            inv!.signals.push({ seq: span.seqStart, ts: span.startedAt, kind: 'error', tone: 'warn', title: `${span.tool} 没有结束回执` })
            if (span.callId) openTools.delete(`${data.id}:${span.callId}`)
          }
          if (activeInvocation?.id === data.id) activeInvocation = undefined
          break
        }
        case 'harness.usage': {
          const data = event.data as EventPayloads['harness.usage']
          const inv = ownerOf(event)
          nodeTokens += (data.inputTokens ?? 0) + (data.outputTokens ?? 0)
          if (inv) {
            // 有的 harness 一次调用只报一个累计用量：超过窗口的不可能是单次请求，不当峰值
            if (!inv.contextWindow || data.inputTokens <= inv.contextWindow) {
              inv.contextPeak = Math.max(inv.contextPeak ?? 0, data.inputTokens)
              if (inv.contextWindow) peakContextRatio = Math.max(peakContextRatio, data.inputTokens / inv.contextWindow)
            }
            if (!inv.tokens) inv.tokens = { input: 0, output: 0, cached: 0 }
            inv.tokens.input += data.inputTokens ?? 0
            inv.tokens.output += data.outputTokens ?? 0
            if (data.cachedTokens) inv.tokens.cached = (inv.tokens.cached ?? 0) + data.cachedTokens
            if (data.costUsd) inv.tokens.costUsd = (inv.tokens.costUsd ?? 0) + data.costUsd
          }
          break
        }
        case 'harness.message': {
          const data = event.data as EventPayloads['harness.message']
          const inv = ownerOf(event)
          const normalized = normalizeHarnessMessage(data.role, data.text, event.actor.type)
          if (normalized.kind === 'human') {
            pushSignal({ seq: event.seq, ts: event.ts, kind: 'human', tone: 'info', title: `${event.actor.type === 'human' ? event.actor.id : '人工'} 提交纠偏（待投递）`, detail: firstLine(normalized.text, 180) })
          } else if (normalized.kind === 'prompt') {
            if (inv && !inv.promptPreview) {
              inv.promptPreview = firstLine(normalized.text, 160)
              inv.promptSeq = event.seq
            }
          } else if (normalized.kind === 'context_usage') {
            if (inv) {
              inv.contextPeak = Math.max(inv.contextPeak ?? 0, normalized.used)
              if (normalized.size) inv.contextWindow = normalized.size
              if (inv.contextWindow && inv.contextWindow > 0) {
                peakContextRatio = Math.max(peakContextRatio, normalized.used / inv.contextWindow)
              }
            }
          } else if (normalized.kind === 'noise') {
            // 协议心跳/配置告警保留在原始 events.jsonl，不污染结构化轨迹消息。
          } else if (inv) {
            if (normalized.kind === 'reply') {
              inv.messages.push({ seq: event.seq, ts: event.ts, role: 'assistant', kind: 'reply', text: normalized.text })
              const summary = firstLine(normalized.text, 180)
              if (summary) inv.assistantSummary = summary
            } else if (normalized.kind === 'thought') {
              inv.messages.push({ seq: event.seq, ts: event.ts, role: 'system', kind: 'thought', text: normalized.text })
            } else if (normalized.kind === 'plan') {
              inv.messages.push({ seq: event.seq, ts: event.ts, role: 'system', kind: 'plan', text: normalized.items?.map(i => `${i.status ? `[${i.status}] ` : ''}${i.title}`).join('\n') || normalized.summary })
            } else {
              inv.messages.push({ seq: event.seq, ts: event.ts, role: 'system', kind: 'system', text: normalized.text })
            }
          }
          break
        }
        case 'harness.tool_call': {
          const data = event.data as EventPayloads['harness.tool_call']
          const inv = ownerOf(event)
          if (data.ok === false) (inv?.signals ?? ensureAttempt(currentAttemptNum).signals).push({ seq: event.seq, ts: event.ts, kind: 'error', tone: 'error', title: `工具失败：${data.tool}`, detail: firstLine(data.output, 180) })
          const key = `${inv?.id ?? ''}:${data.callId ?? ''}`
          if (data.phase === 'start') {
            const span: TraceToolSpan = {
              callId: data.callId,
              seqStart: event.seq,
              tool: data.tool,
              input: data.input,
              startedAt: event.ts,
            }
            if (data.callId) openTools.set(key, span)
            if (inv) inv.toolSpans.push(span)
            nodeToolCalls++
          } else {
            const existing = data.callId ? openTools.get(key) : undefined
            if (existing) {
              existing.seqEnd = event.seq
              existing.endedAt = event.ts
              existing.output = data.output
              existing.ok = data.ok
              existing.durationMs = data.durationMs ?? clampDuration(existing.startedAt, event.ts, runEndMs)
              existing.long = (existing.durationMs ?? 0) >= LONG_STEP_MS
              if (existing.long) nodeLongSteps++
              openTools.delete(key)
            } else {
              const dur = data.durationMs ?? 0
              const startedAt = dur ? new Date(Math.max(0, eventMs - dur)).toISOString() : event.ts
              const span: TraceToolSpan = {
                callId: data.callId,
                seqStart: event.seq,
                seqEnd: event.seq,
                tool: data.tool,
                input: data.input,
                output: data.output,
                ok: data.ok,
                startedAt,
                endedAt: event.ts,
                durationMs: dur,
                long: dur >= LONG_STEP_MS,
              }
              if (inv) inv.toolSpans.push(span)
              nodeToolCalls++
              if (span.long) nodeLongSteps++
            }
          }
          break
        }
        case 'guard.violation': {
          const data = event.data as EventPayloads['guard.violation']
          guardViolations++
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'guard', tone: 'error', title: `守卫拦截：${data.rule}`, detail: data.paths.join(', ') })
          break
        }
        case 'retry.suppressed': {
          const data = event.data as EventPayloads['retry.suppressed']
          retrySuppressedReason = data.reason
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'retry', tone: 'error', title: `重复失败熔断（${data.count} 次）`, detail: data.reason })
          break
        }
        case 'output.invalid': {
          const data = event.data as EventPayloads['output.invalid']
          outputRepairs++
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'output_repair', tone: 'warn', title: `结构化输出未通过校验（第 ${data.attempt} 次）`, detail: data.errors.slice(0, 3).join('；') })
          break
        }
        case 'output.repaired': {
          const data = event.data as EventPayloads['output.repaired']
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'output_repair', tone: 'ok', title: `追问 ${data.attempts} 次后输出修复通过` })
          break
        }
        case 'review.round': {
          const data = event.data as EventPayloads['review.round']
          if (data.round > maxReviewRound) maxReviewRound = data.round
          const issues = data.verdicts.reduce((sum, v) => sum + v.issues, 0)
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'review', tone: data.passed ? 'ok' : 'warn', title: `评审第 ${data.round} 轮${data.passed ? '通过' : `未通过（${issues} 项问题）`}` })
          break
        }
        case 'review.exhausted': {
          const data = event.data as EventPayloads['review.exhausted']
          reviewExhausted = true
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'review', tone: 'error', title: `评审 ${data.rounds} 轮耗尽（${data.action}）`, detail: data.reason })
          break
        }
        case 'rework.started': {
          const data = event.data as EventPayloads['rework.started']
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'review', tone: 'warn', title: `打回 ${data.to} 重做（第 ${data.count} 次）`, detail: firstLine(data.feedback, 180) })
          break
        }
        case 'gate.result': {
          const data = event.data as EventPayloads['gate.result']
          const failed = data.checks.filter((c) => !c.pass).length
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'gate', tone: data.pass ? 'ok' : 'error', title: data.pass ? `门禁通过（${data.checks.length} 项）` : `门禁未通过（${failed}/${data.checks.length} 项失败）` })
          break
        }
        case 'judge.verdict': {
          const data = event.data as EventPayloads['judge.verdict']
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'judge', tone: 'info', title: `判决 ${data.verdicts.length} 条失败项` })
          break
        }
        case 'knowledge.query': {
          const data = event.data as EventPayloads['knowledge.query']
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'knowledge', tone: data.hits ? 'ok' : 'warn', title: `知识检索「${data.query.text.slice(0, 40)}」· ${data.hits} 命中` })
          break
        }
        case 'lesson.recalled': {
          const data = event.data as EventPayloads['lesson.recalled']
          pushSignal({ seq: event.seq, ts: event.ts, kind: 'lesson', tone: 'info', title: data.holdout ? `经验对照组跳过 ${data.ids.length} 条` : `注入 ${data.ids.length} 条历史经验` })
          break
        }
        case 'log': {
          const data = event.data as EventPayloads['log']
          const phase = sessionWaitPhase(event)
          if (phase === 'begin') {
            dialogueWaiting = true
            openWaitStart = eventMs
            if (openRunStart !== undefined) { ran(openRunStart, eventMs); nodeActiveMs += eventMs - openRunStart; openRunStart = undefined }
          } else if (phase === 'end' && dialogueWaiting && openWaitStart !== undefined) {
            dialogueWaiting = false
            allWaitIntervals.push({ start: openWaitStart, end: eventMs, nodeId: gNode.id }); nodeWaitMs += eventMs - openWaitStart
            openWaitStart = undefined; openRunStart = eventMs
          }
          if (phase || event.actor.type === 'human' && data.message === '人工已结束节点对话，交还工作流。') pushSignal({ seq: event.seq, ts: event.ts, kind: 'human', tone: 'info', title: data.message })
          if (/切换 harness|熔断跳过/.test(data.message)) {
            if (!nodeEvents.some((e) => e.type === 'invocation.started' && e.seq > event.seq && (e.data as InvocationStart).fallbackIndex > 0)) {
              nodeFallbackCount++
            }
            pushSignal({ seq: event.seq, ts: event.ts, kind: 'fallback', tone: 'warn', title: firstLine(data.message, 160) ?? data.message })
          }
          break
        }
      }
      lastEventMs = eventMs
    }

    // 处理仍在等待或仍在执行的未闭合窗口
    if (openWaitStart !== undefined) {
      allWaitIntervals.push({ start: openWaitStart, end: runEndMs, nodeId: gNode.id })
      nodeWaitMs += Math.max(0, runEndMs - openWaitStart)
    }
    if (openRunStart !== undefined) {
      ran(openRunStart, runEndMs)
      nodeActiveMs += Math.max(0, runEndMs - openRunStart)
    }
    const queuedMs = openQueueStart === undefined ? 0 : Math.max(0, runEndMs - openQueueStart)
    if (openQueueStart !== undefined) allQueueIntervals.push({ start: openQueueStart, end: runEndMs, nodeId: gNode.id })

    // 避免 invocation.finished 覆盖 tokens 统计缺失
    const usageTokens = (runtime?.usage?.inputTokens ?? 0) + (runtime?.usage?.outputTokens ?? 0)
    const tokens = Math.max(nodeTokens, usageTokens)
    const nodeStartedAt = runtime?.startedAt ?? nodeEvents[0]?.ts
    const nodeEndedAt = runtime?.endedAt ?? (['succeeded', 'failed', 'cancelled', 'skipped'].includes(gNode.status) ? nodeEvents.at(-1)?.ts : undefined)
    const nodeTotalMs = clampDuration(nodeStartedAt, nodeEndedAt, runEndMs)
    const attempts = [...attemptsMap.values()].sort((a, b) => a.attempt - b.attempt)
    // 若仅有调用记录而没有独立 runStart 统计，以调用耗时之和补齐 activeMs
    if (nodeActiveMs === 0 && attempts.length) {
      nodeActiveMs = attempts.reduce((sum, att) => sum + att.invocations.reduce((s, inv) => s + (inv.durationMs ?? 0), 0), 0)
    }

    const nodeBottlenecks: TraceBottleneck[] = []
    const addB = (kind: BottleneckKind, severity: TraceBottleneck['severity'], summary: string, extra: Partial<TraceBottleneck> = {}) => {
      const b: TraceBottleneck = { nodeId: gNode.id, nodeTitle: gNode.title, kind, severity, summary, ...extra }
      nodeBottlenecks.push(b)
      allBottlenecks.push(b)
    }

    if (retrySuppressedReason) {
      addB('repeated_failure', 'critical', `重复失败熔断：${firstLine(retrySuppressedReason, 100)}`, { detail: retrySuppressedReason, count: attempts.length })
    } else if (gNode.status === 'failed' || gNode.status === 'blocked') {
      addB('node_failed', 'critical', `节点${gNode.status === 'blocked' ? '阻塞' : '失败'}：${firstLine(runtime?.error, 100) ?? '未记录原因'}`, { detail: runtime?.error })
    }
    if (guardViolations > 0) {
      addB('guard_violation', 'critical', `触发 ${guardViolations} 次写权限/输出守卫拦截`, { count: guardViolations })
    }
    if (dialogueWaiting && gNode.status === 'running') addB('human_wait', 'warn', '节点会话等待回复', { durationMs: nodeWaitMs })
    else if (gNode.status === 'waiting_human' || nodeWaitMs >= HUMAN_WAIT_WARN_MS) {
      addB('human_wait', gNode.status === 'waiting_human' ? 'critical' : 'warn',
        gNode.status === 'waiting_human' ? `正在等待人工处理（已等 ${fmtShortDuration(nodeWaitMs)}）` : `人工等待耗时 ${fmtShortDuration(nodeWaitMs)}`,
        { durationMs: nodeWaitMs })
    }
    if (gNode.waiting && (gNode.waiting.kind === 'recovery' || queuedMs >= DISPATCH_WAIT_WARN_MS)) {
      addB('dispatch_wait', 'warn', `${gNode.waiting.kind === 'recovery' ? '等恢复' : '排队中'}：${gNode.waiting.reason}（已等 ${fmtShortDuration(queuedMs)}）`, { durationMs: queuedMs })
    }
    if (nodeFallbackCount > 0) {
      addB('harness_fallback', nodeFallbackCount >= 2 ? 'warn' : 'info', `发生 ${nodeFallbackCount} 次 Harness 故障切换`, { count: nodeFallbackCount })
    }
    if (reviewExhausted || maxReviewRound >= 2) {
      addB('review_churn', reviewExhausted ? 'critical' : 'warn', reviewExhausted ? `评审 ${maxReviewRound} 轮耗尽仍未通过` : `评审往返 ${maxReviewRound} 轮`, { count: maxReviewRound })
    }
    if (outputRepairs > 0) {
      addB('output_repair', 'warn', `结构化输出修正 ${outputRepairs} 次`, { count: outputRepairs })
    }
    if (nodeLongSteps >= 2) {
      addB('long_step', 'warn', `${nodeLongSteps} 个工具步骤超过 15 秒`, { count: nodeLongSteps })
    }
    if (peakContextRatio >= 0.8 || compactions > 0) {
      addB('context_pressure', 'warn', compactions ? `上下文触发 ${compactions} 次压缩` : `上下文峰值达窗口 ${Math.round(peakContextRatio * 100)}%`, { count: compactions || undefined })
    }
    const lastMsg = attempts.at(-1)?.invocations.at(-1)?.assistantSummary
    if (gNode.status === 'succeeded' && gNode.kind === 'agent' && (HOLLOW_PATTERN.test(runtime?.summary ?? '') || HOLLOW_PATTERN.test(lastMsg ?? ''))) {
      addB('hollow_execution', 'critical', '节点标记成功但实际未执行或范围未封口（疑似空转）', { detail: runtime?.summary ?? lastMsg, tokens })
    }

    traceNodes.push({
      nodeId: gNode.id,
      title: gNode.title,
      kind: gNode.kind,
      stage: gNode.stage,
      role: gNode.role,
      status: gNode.status,
      ...(gNode.waiting ? { waiting: gNode.waiting } : {}),
      startedAt: nodeStartedAt,
      endedAt: nodeEndedAt,
      totalMs: nodeTotalMs,
      activeMs: nodeActiveMs,
      waitMs: nodeWaitMs,
      tokens,
      fallbackCount: nodeFallbackCount,
      toolCallCount: nodeToolCalls,
      longStepCount: nodeLongSteps,
      reviewRounds: maxReviewRound || undefined,
      summary: runtime?.summary ? plainSummary(runtime.summary) : lastMsg,
      error: runtime?.error,
      outputs: (runtime?.outputs ?? []).map((ref) => ({ path: ref.path, version: ref.version })),
      attempts,
      bottlenecks: nodeBottlenecks,
    })
  }

  // 容器节点显示里面的节点真正执行了多久（重叠只算一次）
  const inside = (id: string, container: string): boolean => {
    const parent = graph.nodes.find((node) => node.id === id)?.parent
    return parent !== undefined && (parent === container || inside(parent, container))
  }
  for (const node of traceNodes) {
    if (!isContainer(node.kind)) continue
    const children = graph.nodes.filter((item) => !isContainer(item.kind) && inside(item.id, node.nodeId))
    node.activeMs = mergeIntervals(children.flatMap((item) => activeByNode.get(item.id) ?? [])).reduce((sum, [a, b]) => sum + (b - a), 0)
  }

  const nodeMap = new Map(traceNodes.map((n) => [n.nodeId, n]))
  const handoffs: TraceHandoff[] = graph.edges.map((edge) => {
    const from = nodeMap.get(edge.from)
    const to = nodeMap.get(edge.to)
    const outputs = from?.outputs ?? []
    const status: TraceHandoff['status'] = edge.kind === 'route' && edge.label === '打回'
      ? 'rework'
      : to?.status === 'failed' || to?.status === 'blocked'
        ? 'blocked'
        : to?.status === 'waiting_human'
          ? 'waiting'
          : from?.status === 'succeeded'
            ? 'passed'
            : 'pending'
    return {
      fromNodeId: edge.from,
      fromTitle: from?.title ?? edge.from,
      fromRole: from?.role,
      toNodeId: edge.to,
      toTitle: to?.title ?? edge.to,
      toRole: to?.role,
      kind: edge.kind === 'route' && edge.label === '打回' ? 'rework' : edge.kind === 'route' ? 'route' : 'dep',
      label: edge.label,
      artifacts: outputs.slice(0, 6),
      artifactCount: outputs.length,
      status,
    }
  })

  const mergedActive = mergeIntervals(allActiveIntervals)
  const activeMs = mergedActive.reduce((sum, [a, b]) => sum + (b - a), 0)
  const mergedWait = mergeIntervals(allWaitIntervals.map((w) => [w.start, w.end]))
  const waitMs = mergedWait.reduce((sum, [a, b]) => sum + (b - a), 0)
  const idleGaps = computeIdleGaps(state.startedAt, state.endedAt, allActiveIntervals, allWaitIntervals, now, allQueueIntervals)
  const idleGapMs = idleGaps.reduce((sum, g) => sum + g.durationMs, 0)

  allBottlenecks.sort((a, b) =>
    (SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
    || ((b.durationMs ?? 0) - (a.durationMs ?? 0))
    || ((b.count ?? 0) - (a.count ?? 0))
    || ((b.tokens ?? 0) - (a.tokens ?? 0)),
  )

  return {
    runId: state.runId,
    requirementId: state.requirementId,
    workflowId: state.workflowId,
    workflowTitle: snapshot.title,
    status: state.status,
    startedAt: state.startedAt,
    endedAt: state.endedAt,
    totalMs,
    activeMs,
    waitMs,
    idleGapMs,
    totalTokens: traceNodes.reduce((sum, n) => sum + n.tokens, 0),
    fallbackCount: traceNodes.reduce((sum, n) => sum + n.fallbackCount, 0),
    toolCallCount: traceNodes.reduce((sum, n) => sum + n.toolCallCount, 0),
    primaryBottleneck: allBottlenecks[0],
    bottlenecks: allBottlenecks,
    handoffs,
    nodes: traceNodes,
    idleGaps,
  }
}

const PRIORITY_DIRS = ['reports', 'test-plan', 'spec', 'decisions', 'reviews', 'evidence', 'cases', 'inputs']

export function groupBoundArtifacts(boundTo?: ArtifactRef[]): AttentionTraceContext['boundSummary'] | undefined {
  if (!boundTo?.length) return undefined
  const groups = new Map<string, ArtifactRef[]>()
  for (const ref of boundTo) {
    const slash = ref.path.indexOf('/')
    const dir = slash > 0 ? ref.path.slice(0, slash) : '.'
    const list = groups.get(dir) ?? []
    list.push(ref)
    groups.set(dir, list)
  }
  const rank = (dir: string) => {
    const idx = PRIORITY_DIRS.indexOf(dir)
    return idx >= 0 ? idx : PRIORITY_DIRS.length + 1
  }
  return {
    total: boundTo.length,
    groups: [...groups.entries()]
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
      .map(([dir, refs]) => ({ dir, count: refs.length, samples: refs.slice(0, 4) })),
  }
}

export function buildAttentionTraceContext(item: AttentionItem, trace?: RunExecutionTrace): AttentionTraceContext {
  const boundSummary = groupBoundArtifacts(item.boundTo)
  if (!trace) {
    return {
      activeMs: 0,
      waitMs: 0,
      totalTokens: 0,
      fallbackCount: 0,
      chain: [],
      nextNodes: [],
      ...(boundSummary ? { boundSummary } : {}),
    }
  }

  // 计算当前待办节点及上游链（按执行/拓扑顺序），以及直接下游节点（批准/回答后即将推进的步骤）
  const preds = new Map<string, string[]>()
  const succs = new Map<string, string[]>()
  for (const h of trace.handoffs) {
    if (h.kind === 'rework') continue
    const p = preds.get(h.toNodeId) ?? []
    p.push(h.fromNodeId)
    preds.set(h.toNodeId, p)
    const s = succs.get(h.fromNodeId) ?? []
    s.push(h.toNodeId)
    succs.set(h.fromNodeId, s)
  }

  const ancestors = new Set<string>([item.nodeId])
  const stack = [item.nodeId]
  while (stack.length) {
    const cur = stack.pop()!
    for (const prev of preds.get(cur) ?? []) {
      if (!ancestors.has(prev)) {
        ancestors.add(prev)
        stack.push(prev)
      }
    }
  }

  const relevant = trace.nodes.filter((n) => ancestors.has(n.nodeId) || n.nodeId === item.nodeId)
  const sourceNodes = relevant.length ? relevant : trace.nodes
  const chain: AttentionTraceStep[] = sourceNodes.map((n) => ({
    nodeId: n.nodeId,
    title: n.title,
    kind: n.kind,
    role: n.role,
    harness: n.attempts.at(-1)?.invocations.at(-1)?.harness,
    status: n.status,
    activeMs: n.activeMs || undefined,
    waitMs: n.waitMs || undefined,
    tokens: n.tokens || undefined,
    fallbackCount: n.fallbackCount || undefined,
    reviewRounds: n.reviewRounds,
    summary: n.summary,
    error: n.error,
    current: n.nodeId === item.nodeId || undefined,
  }))

  const nextIds = succs.get(item.nodeId) ?? []
  const nextNodes = nextIds.map((id) => {
    const node = trace.nodes.find((n) => n.nodeId === id)
    return { nodeId: id, title: node?.title ?? id, role: node?.role }
  })

  const nodeBottleneck = trace.nodes.find((n) => n.nodeId === item.nodeId)?.bottlenecks[0] ?? trace.primaryBottleneck

  return {
    workflowTitle: trace.workflowTitle,
    runStatus: trace.status,
    activeMs: trace.activeMs,
    waitMs: trace.waitMs,
    totalTokens: trace.totalTokens,
    fallbackCount: trace.fallbackCount,
    ...(nodeBottleneck ? { bottleneck: nodeBottleneck } : {}),
    chain,
    nextNodes,
    ...(boundSummary ? { boundSummary } : {}),
  }
}
