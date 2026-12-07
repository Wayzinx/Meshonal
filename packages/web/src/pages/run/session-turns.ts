import type { EventEnvelope, EventPayloads, PlanEntry } from '@meshonal/core'
import { normalizeHarnessMessage } from '@meshonal/core/harness-message'
import { actionKind, type ActionKind } from '../../lib/actions'

export interface SessionToolItem {
  id: string
  callId?: string
  tool: string
  input: string
  output?: string
  ok?: boolean
  ms?: number
  seqStart: number
  seqEnd?: number
  ts: string
  running: boolean
}

export type WorkStep =
  | { kind: 'thought'; seq: number; ts: string; text: string }
  | { kind: 'plan'; seq: number; ts: string; summary: string; items?: PlanEntry[] }
  | { kind: 'tool'; tool: SessionToolItem }
  | { kind: 'system'; seq: number; ts: string; text: string }

export type SessionItem =
  | { kind: 'prompt'; seq: number; ts: string; text: string }
  | { kind: 'human'; seq: number; ts: string; actorId: string; text: string }
  | { kind: 'work'; id: string; steps: WorkStep[]; summary: string; running: boolean; failedCount: number }
  | { kind: 'reply'; seq: number; ts: string; text: string }

export interface SessionAttempt {
  attempt: number
  status: 'running' | 'succeeded' | 'failed' | 'unknown'
  startedAt?: string
  endedAt?: string
  harness?: string
  model?: string
  error?: string
  items: SessionItem[]
  toolCount: number
  thoughtCount: number
  replyCount: number
}

export interface NodeSessionViewModel {
  attempts: SessionAttempt[]
  contextUsage?: { used: number; size?: number; pct?: number }
  totalMessages: number
}

const KIND_SUMMARY: Partial<Record<ActionKind, string>> = {
  read: '读取',
  search: '搜索',
  edit: '修改',
  command: '运行',
  web: '访问',
  knowledge: '检索',
  delegate: '派发',
}

function summarizeWork(steps: WorkStep[]): { summary: string; running: boolean; failedCount: number } {
  let thoughts = 0
  let failedCount = 0
  let running = false
  const byKind = new Map<ActionKind, number>()
  let totalTools = 0

  for (const step of steps) {
    if (step.kind === 'thought') thoughts++
    else if (step.kind === 'tool') {
      totalTools++
      if (step.tool.running) running = true
      if (step.tool.ok === false) failedCount++
      const k = actionKind(step.tool.tool)
      byKind.set(k, (byKind.get(k) ?? 0) + 1)
    }
  }

  const parts: string[] = []
  if (thoughts > 0) parts.push(`思考 ${thoughts} 次`)
  for (const [k, label] of Object.entries(KIND_SUMMARY) as Array<[ActionKind, string]>) {
    const n = byKind.get(k)
    if (n) parts.push(`${label} ${n} 次`)
  }
  const other = byKind.get('other')
  if (other) parts.push(`其他工具 ${other} 次`)
  if (!parts.length && totalTools > 0) parts.push(`执行 ${totalTools} 个工具`)
  if (!parts.length) parts.push(`${steps.length} 条过程记录`)
  if (failedCount > 0) parts.push(`${failedCount} 处失败`)

  return { summary: parts.join(' · '), running, failedCount }
}

/**
 * 将节点原始事件流投影为 Codex App 风格的 Attempt + Turn 会话模型：
 * 1. 按 node.started 拆分为独立 Attempt（多轮重试不互相刷屏）；
 * 2. 通过核心 normalizeHarnessMessage 剥离协议噪音，把 [ACP usage_update] 提取为上下文水位；
 * 3. 配对 tool_call 的 start/end，把连续思考与工具步骤聚合为紧凑的 Work 活动组。
 */
export function buildSessionViewModel(events: EventEnvelope[], nodeRunning: boolean): NodeSessionViewModel {
  const attempts: SessionAttempt[] = []
  let current: {
    attempt: number
    status: SessionAttempt['status']
    startedAt?: string
    endedAt?: string
    harness?: string
    model?: string
    error?: string
    raw: Array<
      | { kind: 'prompt'; seq: number; ts: string; text: string }
      | { kind: 'human'; seq: number; ts: string; actorId: string; text: string }
      | { kind: 'reply'; seq: number; ts: string; text: string }
      | { kind: 'step'; step: WorkStep }
    >
    openTools: Map<string, SessionToolItem>
  } | undefined

  let contextUsage: NodeSessionViewModel['contextUsage']
  let knownContextWindow: number | undefined

  const ensureAttempt = (ts?: string) => {
    if (!current) {
      current = { attempt: attempts.length + 1, status: 'unknown', startedAt: ts, raw: [], openTools: new Map() }
    }
    return current
  }

  const finishAttempt = () => {
    if (!current) return
    // 合并连续的 WorkStep 为一个 Codex 活动组
    const items: SessionItem[] = []
    let workBuf: WorkStep[] = []
    let toolCount = 0
    let thoughtCount = 0
    let replyCount = 0

    const flushWork = () => {
      if (!workBuf.length) return
      // 已结束的尝试里，未见 end 回执的工具不再显示运行中脉动
      if (current!.status !== 'running') {
        for (const s of workBuf) if (s.kind === 'tool') s.tool.running = false
      }
      const meta = summarizeWork(workBuf)
      const first = workBuf[0]!
      const id = first.kind === 'tool' ? `work-${first.tool.seqStart}` : `work-${first.seq}`
      items.push({ kind: 'work', id, steps: workBuf, ...meta })
      workBuf = []
    }

    for (const entry of current.raw) {
      if (entry.kind === 'step') {
        if (entry.step.kind === 'tool') toolCount++
        if (entry.step.kind === 'thought') thoughtCount++
        // 连续相同的短思考不重复堆叠
        workBuf.push(entry.step)
      } else {
        flushWork()
        if (entry.kind === 'reply') replyCount++
        items.push(entry)
      }
    }
    flushWork()

    attempts.push({
      attempt: current.attempt,
      status: current.status,
      startedAt: current.startedAt,
      endedAt: current.endedAt,
      harness: current.harness,
      model: current.model,
      error: current.error,
      items,
      toolCount,
      thoughtCount,
      replyCount,
    })
    current = undefined
  }

  for (const event of events) {
    if (event.type === 'node.started') {
      const data = event.data as EventPayloads['node.started']
      if (current && (current.raw.length > 0 || current.status === 'failed' || current.status === 'succeeded')) finishAttempt()
      current = {
        attempt: data.attempt || attempts.length + 1,
        status: 'running',
        startedAt: event.ts,
        raw: [],
        openTools: new Map(),
      }
      continue
    }

    if (event.type === 'node.finished') {
      const att = ensureAttempt(event.ts)
      att.status = 'succeeded'
      att.endedAt = event.ts
      continue
    }

    if (event.type === 'node.failed') {
      const data = event.data as EventPayloads['node.failed']
      const att = ensureAttempt(event.ts)
      att.status = 'failed'
      att.endedAt = event.ts
      att.error = data.error
      continue
    }

    if (event.type === 'harness.started') {
      const data = event.data as EventPayloads['harness.started']
      const att = ensureAttempt(event.ts)
      att.harness = data.harness
      if (data.model) att.model = data.model
      if (data.contextWindow) knownContextWindow = data.contextWindow
      continue
    }

    if (event.type === 'harness.usage') {
      const data = event.data as EventPayloads['harness.usage']
      if (data.inputTokens > 0) {
        const size = knownContextWindow ?? contextUsage?.size
        contextUsage = {
          used: data.inputTokens,
          ...(size ? { size, pct: Math.min(100, Math.round((data.inputTokens / size) * 100)) } : {}),
        }
      }
      continue
    }

    if (event.type === 'harness.message') {
      const data = event.data as EventPayloads['harness.message']
      const norm = normalizeHarnessMessage(data.role, data.text, event.actor.type)
      if (norm.kind === 'noise') continue
      if (norm.kind === 'context_usage') {
        const size = norm.size ?? knownContextWindow
        contextUsage = {
          used: norm.used,
          ...(size ? { size, pct: Math.min(100, Math.round((norm.used / size) * 100)) } : {}),
        }
        continue
      }
      const att = ensureAttempt(event.ts)
      if (norm.kind === 'human') {
        att.raw.push({ kind: 'human', seq: event.seq, ts: event.ts, actorId: event.actor.type === 'human' ? event.actor.id : '人工', text: norm.text })
      } else if (norm.kind === 'prompt') {
        att.raw.push({ kind: 'prompt', seq: event.seq, ts: event.ts, text: norm.text })
      } else if (norm.kind === 'reply') {
        att.raw.push({ kind: 'reply', seq: event.seq, ts: event.ts, text: norm.text })
      } else if (norm.kind === 'thought') {
        att.raw.push({ kind: 'step', step: { kind: 'thought', seq: event.seq, ts: event.ts, text: norm.text } })
      } else if (norm.kind === 'plan') {
        att.raw.push({ kind: 'step', step: { kind: 'plan', seq: event.seq, ts: event.ts, summary: norm.summary, items: norm.items } })
      } else if (norm.kind === 'system') {
        att.raw.push({ kind: 'step', step: { kind: 'system', seq: event.seq, ts: event.ts, text: norm.text } })
      }
      continue
    }

    if (event.type === 'harness.tool_call') {
      const data = event.data as EventPayloads['harness.tool_call']
      const att = ensureAttempt(event.ts)
      const invKey = event.actor.type === 'agent' && event.actor.invocationId ? `${event.actor.invocationId}:` : ''
      const key = data.callId ? `${invKey}${data.callId}` : undefined
      if (data.phase === 'start') {
        const item: SessionToolItem = {
          id: `t-${event.seq}`,
          callId: data.callId,
          tool: data.tool,
          input: data.input,
          seqStart: event.seq,
          ts: event.ts,
          running: true,
        }
        if (key) att.openTools.set(key, item)
        att.raw.push({ kind: 'step', step: { kind: 'tool', tool: item } })
      } else {
        const existing = key ? att.openTools.get(key) : undefined
        if (existing) {
          existing.seqEnd = event.seq
          existing.output = data.output
          existing.ok = data.ok
          existing.ms = data.durationMs
          existing.running = false
          att.openTools.delete(key!)
        } else {
          const item: SessionToolItem = {
            id: `t-${event.seq}`,
            callId: data.callId,
            tool: data.tool,
            input: data.input,
            output: data.output,
            ok: data.ok,
            ms: data.durationMs,
            seqStart: event.seq,
            seqEnd: event.seq,
            ts: event.ts,
            running: false,
          }
          att.raw.push({ kind: 'step', step: { kind: 'tool', tool: item } })
        }
      }
    }
  }

  if (current) {
    if (!nodeRunning && current.status === 'running') current.status = 'unknown'
    finishAttempt()
  }

  const totalMessages = attempts.reduce((sum, a) => sum + a.replyCount + a.thoughtCount + a.toolCount, 0)
  return { attempts, contextUsage, totalMessages }
}
