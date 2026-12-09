import type { EventEnvelope, EventPayloads, PlanEntry } from '@meshonal/core'
import { normalizeHarnessMessage } from '@meshonal/core/harness-message'
import { actionKind, toolAction, type ActionKind } from '../../lib/actions'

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
  | {
      kind: 'work'
      id: string
      steps: WorkStep[]
      summary: string
      headline: string
      primaryKind?: ActionKind | 'thought'
      running: boolean
      failedCount: number
    }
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

const HEADLINE_FIRST: Record<ActionKind, string> = {
  read: '已读取文件',
  search: '已搜索代码',
  edit: '已编辑文件',
  command: '已运行命令',
  web: '已访问网页',
  knowledge: '已检索知识库',
  delegate: '已派发子任务',
  other: '已调用工具',
}

const HEADLINE_CONT: Record<ActionKind, string> = {
  read: '读取了文件',
  search: '搜索了代码',
  edit: '编辑了文件',
  command: '运行了命令',
  web: '访问了网页',
  knowledge: '检索了知识库',
  delegate: '派发了子任务',
  other: '调用了工具',
}

const HEADLINE_COUNT: Record<ActionKind, (n: number) => string> = {
  read: (n) => `已读取 ${n} 个文件`,
  search: (n) => `已搜索 ${n} 次代码`,
  edit: (n) => `已编辑 ${n} 个文件`,
  command: (n) => `已运行 ${n} 条命令`,
  web: (n) => `已访问 ${n} 个网页`,
  knowledge: (n) => `已检索 ${n} 次知识库`,
  delegate: (n) => `已派发 ${n} 个子任务`,
  other: (n) => `已调用 ${n} 次工具`,
}

const LIVE_VERB: Record<ActionKind, string> = {
  read: '读取',
  search: '搜索',
  edit: '编辑',
  command: '运行',
  web: '访问',
  knowledge: '检索',
  delegate: '派发',
  other: '调用',
}

function compactTarget(kind: ActionKind, target: string): string {
  const clean = target.trim()
  if (!clean) return ''
  if ((kind === 'read' || kind === 'edit') && clean.includes('/')) {
    const base = clean.split('/').filter(Boolean).at(-1)
    if (base) return base
  }
  return clean.length > 34 ? `${clean.slice(0, 33)}…` : clean
}

export interface WorkSummary {
  summary: string
  headline: string
  primaryKind?: ActionKind | 'thought'
  running: boolean
  failedCount: number
}

export function summarizeWork(steps: WorkStep[], trailingRunning = false): WorkSummary {
  let thoughts = 0
  let plans = 0
  let failedCount = 0
  let hasRunningTool = false
  let lastRunningTool: SessionToolItem | undefined
  let singleTool: SessionToolItem | undefined
  const byKind = new Map<ActionKind, number>()
  const kindOrder: ActionKind[] = []
  let totalTools = 0

  for (const step of steps) {
    if (step.kind === 'thought') thoughts++
    else if (step.kind === 'plan') plans++
    else if (step.kind === 'tool') {
      totalTools++
      singleTool = step.tool
      if (step.tool.running) {
        hasRunningTool = true
        lastRunningTool = step.tool
      }
      if (step.tool.ok === false) failedCount++
      const k = actionKind(step.tool.tool)
      if (!byKind.has(k)) kindOrder.push(k)
      byKind.set(k, (byKind.get(k) ?? 0) + 1)
    }
  }

  // summary 保留既有格式（用于 tooltip 及单测兼容）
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
  const summary = parts.join(' · ')

  const running = hasRunningTool || trailingRunning
  let headline: string
  let primaryKind: ActionKind | 'thought' | undefined

  if (running) {
    if (lastRunningTool) {
      const a = toolAction(lastRunningTool.tool, lastRunningTool.input, lastRunningTool.output, lastRunningTool.ok)
      const target = compactTarget(a.kind, a.target)
      headline = target ? `正在${LIVE_VERB[a.kind]} ${target}` : `正在${LIVE_VERB[a.kind]}`
      primaryKind = a.kind
    } else {
      const last = steps.at(-1)
      headline = last?.kind === 'plan' ? '正在更新计划' : '正在思考'
      primaryKind = 'thought'
    }
  } else if (kindOrder.length === 0) {
    primaryKind = 'thought'
    if (thoughts > 0 && plans > 0) headline = '已思考并更新了计划'
    else if (thoughts > 0) headline = thoughts > 1 ? `已思考 ${thoughts} 轮` : '已完成思考'
    else if (plans > 0) headline = '已更新计划'
    else headline = `已记录 ${steps.length} 条过程`
  } else if (kindOrder.length === 1) {
    const k = kindOrder[0]!
    primaryKind = k
    if (thoughts > 0) {
      headline = `已思考并${HEADLINE_CONT[k]}`
    } else if (totalTools === 1 && singleTool) {
      const a = toolAction(singleTool.tool, singleTool.input, singleTool.output, singleTool.ok)
      const target = compactTarget(k, a.target)
      headline = target ? `已${LIVE_VERB[k]} ${target}` : HEADLINE_FIRST[k]
    } else {
      headline = HEADLINE_COUNT[k](totalTools)
    }
  } else {
    const [first, second, third] = kindOrder
    primaryKind = first
    if (kindOrder.length === 2) {
      headline = `${HEADLINE_FIRST[first!]}、${HEADLINE_CONT[second!]}`
    } else if (kindOrder.length === 3) {
      headline = `${HEADLINE_FIRST[first!]}、${HEADLINE_CONT[second!]}、${HEADLINE_CONT[third!]}`
    } else {
      headline = `${HEADLINE_FIRST[first!]}、${HEADLINE_CONT[second!]} 等 ${totalTools} 项操作`
    }
  }

  return { summary, headline, primaryKind, running, failedCount }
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
      | { kind: 'reply'; seq: number; ts: string; text: string; invocationId?: string; streamed?: boolean }
      | { kind: 'step'; step: WorkStep; invocationId?: string; streamed?: boolean }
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

    const flushWork = (isTrailing = false) => {
      if (!workBuf.length) return
      // 已结束的尝试里，未见 end 回执的工具不再显示运行中脉动
      if (current!.status !== 'running') {
        for (const s of workBuf) if (s.kind === 'tool') s.tool.running = false
      }
      const meta = summarizeWork(workBuf, isTrailing && current!.status === 'running')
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
        flushWork(false)
        if (entry.kind === 'reply') {
          replyCount++
          items.push({ kind: 'reply', seq: entry.seq, ts: entry.ts, text: entry.text })
        } else {
          items.push(entry)
        }
      }
    }
    flushWork(true)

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
      const invId = event.actor.type === 'agent' ? event.actor.invocationId : undefined
      if (norm.kind === 'human') {
        att.raw.push({ kind: 'human', seq: event.seq, ts: event.ts, actorId: event.actor.type === 'human' ? event.actor.id : '人工', text: norm.text })
      } else if (norm.kind === 'prompt') {
        att.raw.push({ kind: 'prompt', seq: event.seq, ts: event.ts, text: norm.text })
      } else if (norm.kind === 'reply') {
        const prev = att.raw.at(-1)
        // ACP / Antigravity 流式输出会把一条回复拆成几十上百个连续 token 分片，并在末尾再发一条完整正文；
        // 合并连续同调用分片并去重末尾完整回放，避免 Markdown 链接与行内代码被撕裂。
        if (prev?.kind === 'reply' && prev.invocationId === invId) {
          const prevTrim = prev.text.trim()
          const nextTrim = norm.text.trim()
          const prefixSample = prevTrim.slice(0, Math.min(80, prevTrim.length))
          const isFinalFlush = Boolean(
            prevTrim
            && nextTrim
            && (nextTrim === prevTrim || (prevTrim.length >= 20 && nextTrim.length >= prevTrim.length && nextTrim.startsWith(prefixSample))),
          )
          if (isFinalFlush) {
            prev.text = norm.text
            prev.seq = event.seq
            prev.ts = event.ts
            prev.streamed = false
          } else {
            const endsComplete = /(?:[。.!?！？\n]|```)\s*$/.test(prev.text)
            const looksDelta = prev.streamed || !endsComplete || prev.text.length < 180 || norm.text.length < 180 || /^[\s.,;:!?)\]}>，。、；：）］】`*]/.test(norm.text)
            prev.text = looksDelta ? `${prev.text}${norm.text}` : `${prev.text}\n\n${norm.text}`
            prev.seq = event.seq
            prev.ts = event.ts
            if (looksDelta) prev.streamed = true
          }
        } else {
          att.raw.push({ kind: 'reply', seq: event.seq, ts: event.ts, text: norm.text, invocationId: invId })
        }
      } else if (norm.kind === 'thought') {
        const prev = att.raw.at(-1)
        if (prev?.kind === 'step' && prev.step.kind === 'thought' && prev.invocationId === invId) {
          const prevTrim = prev.step.text.trim()
          const nextTrim = norm.text.trim()
          const isFinalFlush = Boolean(
            prevTrim
            && nextTrim
            && (nextTrim === prevTrim || (prevTrim.length >= 20 && nextTrim.length >= prevTrim.length && nextTrim.startsWith(prevTrim.slice(0, Math.min(80, prevTrim.length))))),
          )
          if (isFinalFlush) {
            prev.step.text = norm.text
            prev.step.seq = event.seq
            prev.step.ts = event.ts
          } else {
            const endsComplete = /[。.!?！？\n]\s*$/.test(prev.step.text)
            const looksDelta = prev.streamed || !endsComplete || prev.step.text.length < 160 || norm.text.length < 160
            prev.step.text = looksDelta ? `${prev.step.text}${norm.text}` : `${prev.step.text}\n${norm.text}`
            prev.step.seq = event.seq
            prev.step.ts = event.ts
            if (looksDelta) prev.streamed = true
          }
        } else {
          att.raw.push({ kind: 'step', step: { kind: 'thought', seq: event.seq, ts: event.ts, text: norm.text }, invocationId: invId })
        }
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
