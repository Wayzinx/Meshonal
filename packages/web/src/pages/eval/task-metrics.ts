import type { GraphNode, LabNode, LabWorkflow, RunDetail, RunExecutionTrace, RunSummary, TraceInvocation, TraceNode } from '@meshonal/core'
import { fmtDuration, totalTokens, costOf } from '../../lib/format'
import { addNode, deleteNode } from './lab-graph'

export type OutputRule = { kind: 'includes' | 'excludes' | 'equals'; value: string }
export type Goals = {
  seconds?: number
  tokens?: number
  dollars?: number
  errors?: number
  output?: OutputRule & { nodeId: string }
}
export type MetricId = 'nodes' | 'completion' | 'output' | 'tools' | 'time' | 'tokens' | 'cost'
export type MetricState = 'pass' | 'fail' | 'unknown' | 'observe' | 'pending'
export interface Focus {
  node: GraphNode
  invocation?: string
  toolSeq?: number
  answer?: boolean
  evidence: string
}
export interface Reading {
  id: MetricId
  title: string
  goal: string
  actual: string
  value?: number
  state: MetricState
  reason: string
  advice: string
  focus?: Focus
  partial?: boolean
}

const quickId = 'quick-expectation'
export const ruleNames = { includes: '包含', excludes: '不包含', equals: '完全等于' }
export function matchesRule(rule: OutputRule, text: string) {
  return rule.kind === 'equals' ? text === rule.value : rule.kind === 'includes' ? text.includes(rule.value) : !text.includes(rule.value)
}

export function quickRule(flow: LabWorkflow): OutputRule | undefined {
  const n = flow.nodes.find(n => n.id === quickId)
  if (!n || !n.value || !isTextRule(n) || !flow.edges.some(e => e.target === quickId && flow.nodes.some(p => p.id === e.source && p.kind === 'agent'))) return
  return { kind: n.kind, value: n.value }
}

export function isTextRule(n: LabNode): n is LabNode & { kind: OutputRule['kind'] } {
  return n.kind === 'includes' || n.kind === 'excludes' || n.kind === 'equals'
}

export function applyQuickRule(flow: LabWorkflow, rule?: OutputRule): LabWorkflow {
  const exists = flow.nodes.some(n => n.id === quickId)
  if (!rule) return exists ? deleteNode(flow, quickId) : flow
  const base = exists ? flow : addNode(flow, rule.kind, quickId)
  return { ...base, nodes: base.nodes.map(n => n.id === quickId ? { ...n, value: rule.value, kind: rule.kind } : n) }
}

export function sameTask(a: RunSummary, b: RunSummary) {
  if (a.runId === b.runId || a.requirementId !== b.requirementId || a.workflowId !== b.workflowId || (a.kind ?? 'workflow') !== (b.kind ?? 'workflow')) return false
  if (b.status === 'running' || b.status === 'waiting_human') return false
  if (a.kind !== 'task') return true
  return !!a.origin?.title && a.origin.title === b.origin?.title
}

export const newestFirst = (a: RunSummary, b: RunSummary) => Date.parse(b.startedAt) - Date.parse(a.startedAt)
export const labelRun = (run: RunSummary) => (run.origin?.title || run.workflowTitle || run.workflowId).slice(0, 92)
export const numeric = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 4 })
export const percent = (n: number, d: number) => d ? Math.round(1000 * n / d) / 10 + '%' : '—'
export const isWorking = (status: RunSummary['status']) => status === 'running' || status === 'waiting_human'
export const isBroken = (n: GraphNode) => n.status === 'failed' || n.status === 'blocked' || n.status === 'stale'
const failedCall = (i: TraceInvocation) => i.outcome && i.outcome !== 'ok'
export const callsOf = (t?: TraceNode) => t?.attempts.flatMap(a => a.invocations) ?? []
export const outputOf = (t?: TraceNode) => {
  const call = callsOf(t).at(-1)
  if (!call || failedCall(call)) return
  const answer = call.messages.filter(m => m.role === 'assistant' && (!m.kind || m.kind === 'reply')).at(-1)
  if (answer?.text.trim()) return { text: answer.text, invocation: call.id }
}

export function inspectNode(detail: RunDetail, node: GraphNode, trace?: TraceNode) {
  const state = detail.run.nodes[node.id]
  const calls = callsOf(trace)
  const tools = calls.flatMap(call => call.toolSpans.map(span => ({ call, span })))
  const failures = tools.filter(t => t.span.ok === false).sort((a, b) => a.span.seqStart - b.span.seqStart)
  const checks = state?.checks ?? []
  const missing = checks.filter(c => !c.pass)
  const fail = failures[0]
  const error = calls.find(failedCall)
  const bottleneck = trace?.bottlenecks.find(b => b.severity !== 'info')
  const issue = missing[0]?.criterion || (fail && fail.span.tool + ' 调用失败') || error?.error || state?.error || node.error || bottleneck?.summary || node.bottleneck?.label
  const signal = fail?.span.output || error?.error || state?.error || bottleneck?.detail
  const focus: Focus = { node, invocation: fail?.call.id ?? error?.id, toolSeq: fail?.span.seqStart,
    evidence: [issue, signal && signal !== issue && signal].filter(Boolean).join(' · ').slice(0, 360) }
  return { node, trace, calls, checks, missing, tools, failures, focus, issue, answer: outputOf(trace),
    elapsed: trace?.totalMs ?? (state?.startedAt && state.endedAt ? Date.parse(state.endedAt) - Date.parse(state.startedAt) : undefined),
    tokens: trace?.tokens ?? (node.usage && totalTokens(node.usage)) }
}

export type NodeReading = ReturnType<typeof inspectNode>
export function inspectRun(d: RunDetail, trace: RunExecutionTrace | undefined, goals: Goals, now = Date.now()) {
  const { run, graph } = d
  const byId = new Map(trace?.nodes.map(t => [t.nodeId, t]))
  const nodes = graph.nodes.map(n => inspectNode(d, n, byId.get(n.id)))
  const relevant = nodes.filter(n => n.node.status !== 'skipped')
  const failed = relevant.filter(n => isBroken(n.node))
  const done = relevant.filter(n => n.node.status === 'succeeded')
  const working = !d.interrupted && isWorking(run.status)
  const checks = nodes.flatMap(n => n.checks)
  const passed = checks.filter(c => c.pass).length
  const errors = nodes.flatMap(n => n.failures)
  const tools = nodes.flatMap(n => n.tools).filter(t => t.span.ok !== undefined)
  const completeTools = !!trace && trace.toolCallCount === tools.length
  const budget = d.budget?.budget ?? run.budget
  const target = goals.output
  const output = target && nodes.find(n => n.node.id === target.nodeId)
  const hit = target && output?.answer && output.node.status === 'succeeded' ? matchesRule(target, output.answer.text) : undefined
  const blocked = failed[0] ?? relevant.find(n => n.node.status === 'waiting_human') ?? relevant.find(n => n.issue)
  const fallback = relevant.find(n => n.calls.length) ?? relevant[0]
  const criteria = nodes.find(n => n.missing.length) ?? nodes.find(n => n.checks.length)
  const firstTool = nodes.filter(n => n.failures.length).sort((a, b) => a.failures[0]!.span.seqStart - b.failures[0]!.span.seqStart)[0]
  const failure = firstTool?.failures[0]?.span
  const worst = (key: 'tokens' | 'elapsed') => [...relevant].filter(n => n[key] !== undefined).sort((a,b) => b[key]! - a[key]!)[0]
  const count = relevant.length
  const toolLimit = goals.errors ?? 0
  const rows: Reading[] = [
    { id: 'output', title: '回答质量', goal: target ? ruleNames[target.kind] + '「' + target.value + '」' : '待设预期',
      actual: hit === undefined ? (target ? output?.answer ? '节点未完成' : '无回复记录' : '未评估') : hit ? '符合' : '不符合',
      state: hit === undefined ? 'unknown' : hit ? 'pass' : 'fail', value: hit === undefined ? undefined : Number(hit),
      reason: target ? '「' + (output?.node.title || target.nodeId) + '」最后一次调用的最终回复应' + ruleNames[target.kind] + '「' + target.value + '」。' : '任务执行完成后，还需核对回答是否满足业务预期。',
      advice: target ? '对照原始问题，检查提示里的条件、遗漏的信息和工具回执。' : '选择输出节点，填写回答必须包含的内容。复杂判断可用评分工作流。',
      focus: output ? { node: output.node, invocation: output.answer?.invocation, answer: true, evidence: output.answer?.text.slice(0, 380) ?? '未找到可核对的最终回复。' } : undefined },
    { id: 'nodes', title: '节点完成率', goal: '100%', actual: count ? done.length + ' / ' + count + ' · ' + percent(done.length, count) : '—',
      value: count ? done.length / count : undefined, partial: working || d.interrupted, state: d.interrupted ? 'unknown' : failed.length || run.status === 'failed' ? 'fail'
        : working ? 'pending' : run.status === 'succeeded' && count && done.length === count ? 'pass' : 'unknown',
      reason: (d.interrupted ? '运行已中断，未完成的节点需要继续执行。' : '成功节点占全部非跳过节点的比例。') + (failed.length ? failed.length + ' 个节点失败、阻塞或已过期。' : ''),
      advice: blocked ? '先核对当前节点的输入与依赖。若上游产物有误，先修正上游。' : '查看各节点输出是否符合预期。', focus: (blocked ?? fallback)?.focus },
    { id: 'completion', title: '自检通过率', goal: '100%', actual: checks.length ? passed + ' / ' + checks.length + ' · ' + percent(passed, checks.length) : '未记录',
      value: checks.length ? passed / checks.length : undefined, state: !checks.length ? 'unknown' : passed < checks.length ? 'fail' : working ? 'pending' : 'pass',
      reason: '各节点最近一次完成标准自检，按检查项计数。' + (!checks.length ? '本次没有结构化自检记录。' : ''),
      advice: '核对具体标准和完成证据，缺少的验收条件可以补进分支指令。', focus: criteria && { ...criteria.focus, evidence: (criteria.missing[0] ?? criteria.checks[0])!.criterion } },
    { id: 'tools', title: '工具失败次数', goal: '≤ ' + toolLimit + ' 次', actual: !tools.length ? '未记录' : errors.length + ' / ' + tools.length + (completeTools ? ' 次' : ' 次（部分）'),
      value: tools.length ? errors.length : undefined, partial: !completeTools, state: errors.length > toolLimit ? 'fail' : !tools.length || !completeTools ? 'unknown' : working ? 'pending' : 'pass',
      reason: '统计有明确结果的工具调用，包含重试。' + (!completeTools ? '缺少部分事件，无法判断完整结果。' : ''),
      advice: failure ? '这里是最早记录的失败调用。先看后面是否重试成功，再判断它对结果的影响。' : '检查调用参数和回执是否符合预期。',
      focus: firstTool && failure ? { ...firstTool.focus, evidence: [failure.tool + ' 调用失败', failure.output].filter(Boolean).join(' · ').slice(0, 360) }
        : nodes.find(n => n.tools.length)?.focus },
  ]
  const add = (id: 'tokens' | 'time' | 'cost', title: string, value: number | undefined, limit: number | undefined,
    format: (n: number) => string, focus: NodeReading | undefined, reason: string, advice: string, partial = false, approx = false) => {
    rows.push({ id, title, goal: limit === undefined ? '仅观察' : '≤ ' + format(limit), value, partial,
      actual: value === undefined ? '未上报' : (partial ? '≥ ' : approx ? '约 ' : '') + format(value),
      state: value === undefined ? 'unknown' : limit === undefined ? 'observe' : value > limit ? 'fail' : partial ? 'unknown' : working ? 'pending' : 'pass',
      focus: focus && { node: focus.node, evidence: focus.focus.evidence || (id === 'time' ? '单节点耗时最长' : '单节点 Token 用量最高') },
      reason, advice })
  }
  const duration = run.endedAt ? Date.parse(run.endedAt) - Date.parse(run.startedAt) : working ? now - Date.parse(run.startedAt) : trace?.totalMs
  add('time', '总耗时', duration, goals.seconds !== undefined ? goals.seconds * 1000 : budget?.minutes !== undefined ? budget.minutes * 60000 : undefined,
    fmtDuration, worst('elapsed'), '从任务开始到结束的时间，包含等待。' + (trace?.waitMs ? '人工等待 ' + fmtDuration(trace.waitMs) + '。' : ''),
    '先区分等待和执行耗时，再检查最慢节点的工具调用和重试。')
  const tokens = totalTokens(d.usage) || trace?.totalTokens || undefined
  add('tokens', 'Token 用量', tokens, goals.tokens ?? budget?.tokens, numeric, worst('tokens'), '输入与输出 Token 合计。', '检查用量最高的节点，优先删减重复历史和冗长回执。', false, d.usage?.estimated)
  add('cost', '模型成本', d.usage?.costUsd, goals.dollars ?? budget?.costUsd, n => '$' + numeric(n), worst('tokens'), costOf(d.usage).title + '。', '从 Token 用量最高的节点开始检查模型和输入长度。', !!d.usage?.unpricedTokens)
  return { rows, nodes, working }
}

export function difference(a: Reading | undefined, b: Reading) {
  if (a?.value === undefined || b.value === undefined || a.partial || b.partial) return
  const delta = b.value - a.value
  if (!delta) return { text: '持平', trend: 'even' }
  const more = ['nodes', 'output', 'completion'].includes(b.id)
  const number = Math.abs(delta)
  const value = b.id === 'time' ? fmtDuration(number) : b.id === 'cost' ? '$' + numeric(number)
    : more ? numeric(Math.round(number * 1000) / 10) + ' 个百分点' : numeric(number)
  return { text: b.id === 'output' ? delta > 0 ? '转为符合' : '转为不符' : (delta > 0 ? '+' : '−') + value, trend: (delta > 0) === more ? 'better' : 'worse' }
}
