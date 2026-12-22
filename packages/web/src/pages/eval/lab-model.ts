import type { LabAgent, LabOptions, LabOrigin, LabReport, LabTrial, LabVariant, ReplayContext, ReplayStep } from '@meshonal/core'

export const levelName = { model: '模型请求', agent: '执行器输入', events: '事件还原' }
export const reportStatus = { running: '运行中', completed: '已完成', partial: '部分完成', error: '未完成', cancelled: '已取消' }
export const roleName = { system: '系统提示', user: '用户输入', assistant: '历史回复', tool: '工具回执' }

export function labLink(origin: Exclude<LabOrigin, { kind: 'prompt' }>, invocation?: string, toolSeq?: number) {
  const query = new URLSearchParams({ tab: 'lab' })
  if (origin.kind === 'node') {
    query.set('runId', origin.runId)
    query.set('nodeId', origin.nodeId)
    if (invocation) query.set('invocation', invocation)
    if (toolSeq !== undefined) query.set('toolSeq', String(toolSeq))
  } else if (origin.kind === 'trial') {
    query.set('fromReport', origin.reportId)
    query.set('variant', origin.variant)
    query.set('repeat', String(origin.repeat))
  } else {
    query.set('scope', origin.scope)
    query.set('threadId', origin.threadId)
    query.set('messageId', origin.messageId)
  }
  return '/eval?' + query
}

export function readOrigin(q: URLSearchParams): LabOrigin | undefined {
  const runId = q.get('runId'), nodeId = q.get('nodeId')
  const scope = q.get('scope'), threadId = q.get('threadId'), messageId = q.get('messageId')
  if (runId && nodeId) return { kind: 'node', runId, nodeId }
  const reportId = q.get('fromReport'), variant = q.get('variant'), repeat = Number(q.get('repeat'))
  if (reportId && (variant === 'A' || variant === 'A+' || variant === 'B' || variant === 'B+') && Number.isInteger(repeat) && repeat >= 1 && repeat <= 5) {
    return { kind: 'trial', reportId, variant, repeat }
  }
  if (threadId && messageId && (scope === 'space' || scope === 'personal')) return { kind: 'message', threadId, messageId, scope }
}

export function firstSignal(steps: ReplayStep[]) {
  return steps.find(s => s.error || s.signals?.some(item => item.label !== '上下文压缩'))
}

export function locateStep(steps: ReplayStep[], stepId: string | undefined, invocation: string | null, toolSeq: string | null, answer: boolean) {
  if (stepId) return steps.find(s => s.id === stepId)
  if (toolSeq) return steps.find(s => s.toolSeqs?.includes(Number(toolSeq)) && (!invocation || s.invocationId === invocation))
  if (!invocation) return
  const calls = steps.filter(s => s.invocationId === invocation)
  return answer ? calls.at(-1) : firstSignal(calls) ?? calls[0]
}

export function inputKeys(step: ReplayStep) {
  return [...step.messages, ...(step.tools ? [step.tools] : []), ...(step.schema ? [step.schema] : [])]
}

export function tokenSum(context: ReplayContext, step: ReplayStep) {
  return inputKeys(step).reduce((n, key) => n + (context.parts[key]?.tokens ?? 0), 0)
}

/** 同内容消息可能重复出现，按出现次数抵消，保持本轮的真实顺序。 */
export function extraIndices(current: string[], previous: string[]) {
  const count = new Map<string, number>()
  for (const id of previous) count.set(id, (count.get(id) ?? 0) + 1)
  const extra = new Set<number>()
  current.forEach((id, i) => {
    if (count.get(id)) count.set(id, count.get(id)! - 1)
    else extra.add(i)
  })
  return extra
}

export const agentKey = (a: LabAgent) => JSON.stringify([a.harness, a.model])
export const agentLabel = (a: LabAgent) => [a.harness, a.model, a.profile].filter(Boolean).join(' · ')
export function agentOf(step: ReplayStep, options: LabOptions): LabAgent | undefined {
  const targets = options.targets
  const sameModel = (t: LabOptions['targets'][number]) => !!step.model && (t.model === step.model || t.modelId === step.model)
  const t = targets.find(t => sameModel(t) && t.harness === step.harness) ?? targets.find(t => sameModel(t) && t.native)
    ?? targets.find(t => t.harness === step.harness) ?? targets.find(t => t.native) ?? targets[0]
  return t && { harness: t.harness, model: t.model }
}

export function pairStats(report: LabReport, left: LabVariant['id'], right: LabVariant['id']) {
  const valid = (t: LabTrial | undefined) => t?.status === 'completed' && t.verdict?.outcome !== 'insufficient' && t.verdict?.score !== undefined
  const pairs: Array<{ left: LabTrial; right: LabTrial }> = []
  for (const a of report.trials.filter(t => t.variant === left)) {
    const b = report.trials.find(t => t.variant === right && t.repeat === a.repeat)
    if (valid(a) && b && valid(b)) pairs.push({ left: a, right: b })
  }
  const delta = pairs.reduce((sum, pair) => sum + pair.right.verdict!.score! - pair.left.verdict!.score!, 0)
  const wins = pairs.filter(p => p.left.verdict!.outcome === 'fail' && p.right.verdict!.outcome === 'pass').length
  const losses = pairs.filter(p => p.left.verdict!.outcome === 'pass' && p.right.verdict!.outcome === 'fail').length
  return { total: pairs.length, delta: pairs.length ? Math.round(delta / pairs.length * 10) / 10 : undefined, wins, losses }
}

export function contrasts(report: LabReport) {
  const pairs: Array<[LabVariant['id'], LabVariant['id'], string]> = [
    ['A', 'A+', '修改上下文'], ['B', 'B+', '修改上下文'], ['A', 'B', '更换 Agent'], ['A+', 'B+', '更换 Agent'],
  ]
  return pairs.filter(([a, b]) => [a, b].every(id => report.variants.some(v => v.id === id)))
}

export function firstDifference(a?: LabTrial, b?: LabTrial) {
  if (!a || !b || a.execution !== 'messages' || b.execution !== 'messages') return
  const left = a.spans.filter(s => s.kind === 'llm')
  const right = b.spans.filter(s => s.kind === 'llm')
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const l = left[i]!.attributes, r = right[i]!.attributes
    if (!l || !r || l.stepId !== r.stepId) return
    if (l.actions !== r.actions || l.text !== r.text) {
      return { stepId: String(l.stepId), round: Number(l.round), label: l.actions !== r.actions ? '工具选择或参数不同' : '回复内容不同' }
    }
  }
}

