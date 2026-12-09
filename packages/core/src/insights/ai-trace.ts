import type { RunExecutionTrace, TraceBottleneck, TraceNode, TraceSignal } from '../api.js'
import type { NodeKind, NodeStatus, RunStatus } from '../types.js'
import { estimateTokens } from '../util/tokens.js'
import { traceEvidence } from './trace-evidence.js'

export interface AiTraceToolFailure {
  seq: number
  tool: string
  input: string
  output?: string
  durationMs?: number
  status: 'failed' | 'unclosed'
}

export interface AiTraceAttemptDigest {
  attempt: number
  status: NodeStatus | 'running'
  durationMs?: number
  error?: string
  harnesses: string[]
  toolSummary: Record<string, { total: number; ok: number; failed: number; unknown: number }>
  failedOrAnomalousTools: AiTraceToolFailure[]
  keySignals: Array<{ seq: number; kind: TraceSignal['kind']; tone: TraceSignal['tone']; title: string; detail?: string }>
  lastThought?: string
  assistantConclusion?: string
}

export interface AiTraceNodeDigest {
  nodeId: string
  title: string
  kind: NodeKind
  role?: string
  status: NodeStatus
  activeMs: number
  waitMs: number
  tokens: number
  toolCallCount: number
  fallbackCount: number
  error?: string
  summary?: string
  bottlenecks: Array<{ kind: TraceBottleneck['kind']; severity: TraceBottleneck['severity']; summary: string }>
  outputs: Array<{ path: string; version?: number }>
  attempts: AiTraceAttemptDigest[]
}

export interface AiTraceCausalStep {
  seq: number
  nodeId: string
  attempt: number
  invocationId?: string
  at: string
  kind: string
  summary: string
  detail?: string
}

export interface AiTraceProjection {
  schema: 'meshonal.ai-trace.v1'
  runId: string
  requirementId: string
  workflowTitle: string
  status: RunStatus
  focusNodeId?: string
  summary: {
    totalMs: number
    activeMs: number
    waitMs: number
    idleGapMs: number
    totalTokens: number
    toolCallCount: number
    fallbackCount: number
    nodeCounts: { total: number; succeeded: number; failed: number; running: number; pending: number }
  }
  primaryBottleneck?: { nodeId: string; kind: TraceBottleneck['kind']; severity: TraceBottleneck['severity']; summary: string }
  bottlenecks: Array<{ nodeId: string; kind: TraceBottleneck['kind']; severity: TraceBottleneck['severity']; summary: string }>
  causalChain: AiTraceCausalStep[]
  evidence: ReturnType<typeof traceEvidence>
  nodes: AiTraceNodeDigest[]
  markdown: string
  estimatedTokens: number
}

export interface AiTraceOptions {
  nodeId?: string
  evidenceLimit?: number
  maxAttemptsPerNode?: number
  maxToolFailuresPerAttempt?: number
}

const clip = (s: string | undefined, max: number): string | undefined => {
  if (!s) return undefined
  const t = s.trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

const oneLine = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim()

const fmtMs = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m ${secs}s`
}

function summarizeNode(node: TraceNode, maxAttempts: number, maxFailures: number, focused = false): AiTraceNodeDigest {
  const attempts = node.attempts.length <= maxAttempts
    ? node.attempts
    : [node.attempts[0]!, ...node.attempts.slice(-(maxAttempts - 1))]
  // 指定单节点深入排查时放宽结论与报错上限，避免长回复或完整失败清单在半途被截断。
  const toolOutputMax = focused ? 800 : 320
  const thoughtMax = focused ? 600 : 280
  const conclusionMax = focused ? 2400 : 360
  const errorMax = focused ? 600 : 260
  const nodeErrorMax = focused ? 600 : 300
  const summaryMax = focused ? 600 : 280

  const digestAttempts: AiTraceAttemptDigest[] = attempts.map((att) => {
    const harnesses = new Set<string>()
    const toolSummary: AiTraceAttemptDigest['toolSummary'] = {}
    const failedOrAnomalousTools: AiTraceToolFailure[] = []
    const keySignals: AiTraceAttemptDigest['keySignals'] = []
    let lastThought: string | undefined
    let assistantConclusion: string | undefined

    for (const sig of att.signals) {
      if (sig.tone === 'error' || sig.tone === 'warn' || sig.kind === 'human') {
        keySignals.push({ seq: sig.seq, kind: sig.kind, tone: sig.tone, title: sig.title, ...(sig.detail ? { detail: clip(sig.detail, 200) } : {}) })
      }
    }

    for (const inv of att.invocations) {
      harnesses.add(inv.model ? `${inv.harness}/${inv.model}` : inv.harness)
      for (const sig of inv.signals) {
        if (sig.tone === 'error' || sig.tone === 'warn' || sig.kind === 'human') {
          keySignals.push({ seq: sig.seq, kind: sig.kind, tone: sig.tone, title: sig.title, ...(sig.detail ? { detail: clip(sig.detail, 200) } : {}) })
        }
      }
      for (const tool of inv.toolSpans) {
        const bucket = toolSummary[tool.tool] ??= { total: 0, ok: 0, failed: 0, unknown: 0 }
        bucket.total++
        if (tool.ok === true) bucket.ok++
        else if (tool.ok === false) bucket.failed++
        else bucket.unknown++

        const unclosed = tool.seqEnd === undefined && Boolean(inv.endedAt)
        if ((tool.ok === false || unclosed) && failedOrAnomalousTools.length < maxFailures) {
          failedOrAnomalousTools.push({
            seq: tool.seqEnd ?? tool.seqStart,
            tool: tool.tool,
            input: clip(tool.input, 220) ?? '',
            ...(tool.output ? { output: clip(tool.output, toolOutputMax) } : {}),
            ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
            status: tool.ok === false ? 'failed' : 'unclosed',
          })
        }
      }
      for (const msg of inv.messages) {
        if (msg.kind === 'thought') lastThought = clip(msg.text, thoughtMax)
        else if (msg.kind === 'reply' || msg.role === 'assistant') assistantConclusion = clip(msg.text, conclusionMax)
      }
      if (!assistantConclusion && inv.assistantSummary) assistantConclusion = clip(inv.assistantSummary, conclusionMax)
    }

    return {
      attempt: att.attempt,
      status: att.status,
      ...(att.durationMs !== undefined ? { durationMs: att.durationMs } : {}),
      ...(att.error ? { error: clip(att.error, errorMax) } : {}),
      harnesses: [...harnesses],
      toolSummary,
      failedOrAnomalousTools,
      keySignals: keySignals.slice(0, 10),
      ...(lastThought ? { lastThought } : {}),
      ...(assistantConclusion ? { assistantConclusion } : {}),
    }
  })

  return {
    nodeId: node.nodeId,
    title: node.title,
    kind: node.kind,
    ...(node.role ? { role: node.role } : {}),
    status: node.status,
    activeMs: node.activeMs,
    waitMs: node.waitMs,
    tokens: node.tokens,
    toolCallCount: node.toolCallCount,
    fallbackCount: node.fallbackCount,
    ...(node.error ? { error: clip(node.error, nodeErrorMax) } : {}),
    ...(node.summary ? { summary: clip(node.summary, summaryMax) } : {}),
    bottlenecks: node.bottlenecks.slice(0, 5).map(({ kind, severity, summary }) => ({ kind, severity, summary })),
    outputs: node.outputs.slice(0, 12),
    attempts: digestAttempts,
  }
}

function buildMarkdown(p: Omit<AiTraceProjection, 'markdown' | 'estimatedTokens'>): string {
  const lines: string[] = [
    `# Run Trace · ${p.workflowTitle} (\`${p.runId}\`)`,
    `- 状态: **${p.status}** | 总耗时: ${fmtMs(p.summary.totalMs)}（有效 ${fmtMs(p.summary.activeMs)} / 等待 ${fmtMs(p.summary.waitMs)}）`,
    `- 节点: ${p.summary.nodeCounts.succeeded}/${p.summary.nodeCounts.total} 成功，${p.summary.nodeCounts.failed} 失败，${p.summary.nodeCounts.running} 运行中 | 工具调用: ${p.summary.toolCallCount} | Harness 切换: ${p.summary.fallbackCount} | Token: ${p.summary.totalTokens}`,
  ]
  if (p.focusNodeId) lines.push(`- 聚焦节点: \`${p.focusNodeId}\``)

  if (p.bottlenecks.length) {
    lines.push('', '## 关键卡点与异常')
    for (const b of p.bottlenecks.slice(0, 8)) {
      lines.push(`- [${b.severity.toUpperCase()}] \`${b.nodeId}\` (${b.kind}): ${oneLine(b.summary)}`)
    }
  }

  if (p.causalChain.length) {
    lines.push('', '## 关键因果轨迹（按事件序号）')
    for (const step of p.causalChain) {
      const detail = step.detail ? oneLine(step.detail) : ''
      lines.push(`- \`#${step.seq}\` \`${step.nodeId}\` (第 ${step.attempt} 次) **${oneLine(step.summary)}**${detail ? ` — ${detail}` : ''}`)
    }
  }

  lines.push('', '## 节点轨迹摘要')
  for (const n of p.nodes) {
    const header = `### \`${n.nodeId}\` ${oneLine(n.title)} [${n.status}]`
    const meta = `耗时 ${fmtMs(n.activeMs)} · 工具 ${n.toolCallCount} · Token ${n.tokens}${n.fallbackCount ? ` · 切换×${n.fallbackCount}` : ''}`
    lines.push(header, `- ${meta}`)
    if (n.error) lines.push(`- 错误: ${oneLine(n.error)}`)
    if (n.summary) lines.push(`- 小结: ${oneLine(n.summary)}`)
    for (const att of n.attempts) {
      const tools = Object.entries(att.toolSummary).map(([name, c]) => `${name}×${c.total}${c.failed ? `(败${c.failed})` : ''}`).join(', ')
      lines.push(`  - 第 ${att.attempt} 次 [${att.status}]${att.harnesses.length ? ` (${att.harnesses.join(' → ')})` : ''}${tools ? ` | 工具: ${tools}` : ''}`)
      if (att.error) lines.push(`    - 尝试错误: ${oneLine(att.error)}`)
      for (const fail of att.failedOrAnomalousTools) {
        const out = fail.output ? oneLine(fail.output) : ''
        lines.push(`    - 异常工具 \`#${fail.seq}\` ${fail.tool} [${fail.status}]: ${oneLine(fail.input)}${out ? ` => ${out}` : ''}`)
      }
      if (att.lastThought) lines.push(`    - 最近思考: ${oneLine(att.lastThought)}`)
      if (att.assistantConclusion) lines.push(`    - 结论: ${oneLine(att.assistantConclusion)}`)
    }
  }
  return lines.join('\n')
}

/**
 * 面向 AI（总管 / Lead / 外部排障模型 / 评测裁判）的统一轨迹投影。
 * 与人类瀑布树共享同一份 buildExecutionTrace 底层数据，按 token 预算压缩冗余成功步骤、
 * 完整保留因果链、失败工具、思考结论与 #seq 证据坐标。
 */
export function projectTraceForAI(trace: RunExecutionTrace, options: AiTraceOptions = {}): AiTraceProjection {
  const focusNodeId = options.nodeId
  const evidence = traceEvidence(trace, focusNodeId, options.evidenceLimit ?? 16)
  const maxAttempts = options.maxAttemptsPerNode ?? (focusNodeId ? 6 : 3)
  const maxFailures = options.maxToolFailuresPerAttempt ?? (focusNodeId ? 8 : 4)

  const targetNodes = focusNodeId
    ? trace.nodes.filter(n => n.nodeId === focusNodeId)
    : trace.nodes

  const nodeCounts = {
    total: trace.nodes.length,
    succeeded: trace.nodes.filter(n => n.status === 'succeeded' || n.status === 'skipped').length,
    failed: trace.nodes.filter(n => n.status === 'failed' || n.status === 'blocked').length,
    running: trace.nodes.filter(n => n.status === 'running' || n.status === 'waiting_human').length,
    pending: trace.nodes.filter(n => n.status === 'pending' || n.status === 'ready').length,
  }

  const causalChain: AiTraceCausalStep[] = evidence.steps.map((s) => ({
    seq: s.seq,
    nodeId: s.nodeId,
    attempt: s.attempt,
    ...(s.invocationId ? { invocationId: s.invocationId } : {}),
    at: s.at,
    kind: s.step.includes('失败') ? 'failure' : s.step.includes('纠偏') ? 'human' : 'evidence',
    summary: s.step,
    ...(s.detail ? { detail: s.detail } : {}),
  }))

  const bottlenecks = trace.bottlenecks
    .filter(b => !focusNodeId || b.nodeId === focusNodeId)
    .slice(0, 12)
    .map(({ nodeId, kind, severity, summary }) => ({ nodeId, kind, severity, summary }))

  const base: Omit<AiTraceProjection, 'markdown' | 'estimatedTokens'> = {
    schema: 'meshonal.ai-trace.v1',
    runId: trace.runId,
    requirementId: trace.requirementId,
    workflowTitle: trace.workflowTitle,
    status: trace.status,
    ...(focusNodeId ? { focusNodeId } : {}),
    summary: {
      totalMs: trace.totalMs,
      activeMs: trace.activeMs,
      waitMs: trace.waitMs,
      idleGapMs: trace.idleGapMs,
      totalTokens: trace.totalTokens,
      toolCallCount: trace.toolCallCount,
      fallbackCount: trace.fallbackCount,
      nodeCounts,
    },
    ...(trace.primaryBottleneck ? {
      primaryBottleneck: {
        nodeId: trace.primaryBottleneck.nodeId,
        kind: trace.primaryBottleneck.kind,
        severity: trace.primaryBottleneck.severity,
        summary: trace.primaryBottleneck.summary,
      },
    } : {}),
    bottlenecks,
    causalChain,
    evidence,
    nodes: targetNodes.map(n => summarizeNode(n, maxAttempts, maxFailures, Boolean(focusNodeId))),
  }

  const markdown = buildMarkdown(base)
  return { ...base, markdown, estimatedTokens: estimateTokens(markdown) }
}
