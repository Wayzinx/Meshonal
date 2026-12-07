import type { RunExecutionTrace } from '../api.js'

/** 模型只需可核实的步骤和日志坐标。保留最早异常，避免被后续重试淹没；指定节点时也能调查表面成功的步骤。 */
export function traceEvidence(trace: RunExecutionTrace, nodeId?: string, limit = 12) {
  type Step = { nodeId: string; attempt: number; invocationId?: string; seq: number; at: string; step: string; detail?: string }
  const steps: Step[] = []
  for (const node of trace.nodes) {
    if (nodeId && node.nodeId !== nodeId) continue
    for (const attempt of node.attempts) {
      const base = { nodeId: node.nodeId, attempt: attempt.attempt }
      for (const [invocationId, signals] of [[undefined, attempt.signals] as const, ...attempt.invocations.map(i => [i.id, i.signals] as const)]) {
        for (const s of signals) if (s.tone === 'error' || s.tone === 'warn' || s.kind === 'human') steps.push({ ...base, invocationId, seq: s.seq, at: s.ts, step: s.title, detail: s.detail?.slice(0, 180) })
      }
      if (nodeId) for (const inv of attempt.invocations) for (const tool of inv.toolSpans) {
        if (tool.ok === false || (tool.seqEnd === undefined && inv.endedAt)) continue
        steps.push({ ...base, invocationId: inv.id, seq: tool.seqEnd ?? tool.seqStart, at: tool.endedAt ?? tool.startedAt, step: `${tool.tool} · ${tool.ok ? '成功' : '结果未确认'}`, detail: tool.input.slice(0, 180) })
      }
    }
  }
  steps.sort((a, b) => a.seq - b.seq)
  const shown = steps.length <= limit ? steps : limit <= 1 ? steps.slice(0, limit) : [steps[0]!, ...steps.slice(1 - limit)]
  return { total: steps.length, steps: shown }
}
