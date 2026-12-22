import type { ProjectStores } from '../interfaces.js'
import type { EventEnvelope, EventPayloads, Invocation } from '../types.js'
import type { StewardStore } from '../steward/store.js'
import { assertNodeId, assertRunId } from '../store/paths.js'
import { nodeQuality } from '../insights/node-quality.js'
import { nodeFollowupStore, type NodeFollowupTurn } from '../engine/node-followup.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { readInvocationContext, ReplayRecorder, replayFingerprint, replayRedactor, type ReplayContext, type ReplayStep } from './replay-context.js'
import type { LabReport, LabTrial } from './lab-runner.js'

export type LabOrigin =
  | { kind: 'node'; runId: string; nodeId: string }
  | { kind: 'message'; scope: 'personal' | 'space'; threadId: string; messageId: string }
  | { kind: 'trial'; reportId: string; variant: LabTrial['variant']; repeat: number }
  | { kind: 'prompt'; prompt: string }

export interface LabSource {
  origin: LabOrigin
  title: string
  fingerprint: string
  context: ReplayContext
  personal?: boolean
}

function source(origin: LabOrigin, title: string, context: ReplayContext): LabSource {
  return { origin, title, context, fingerprint: sha256(canonicalJson({ origin, context })),
    personal: origin.kind === 'message' && origin.scope === 'personal' || undefined }
}

export function trialLabSource(report: LabReport, trial: LabTrial, context: ReplayContext): LabSource {
  if (replayFingerprint(context) !== trial.contextHash) throw new Error('分支快照校验失败，无法回放')
  const { variant, repeat } = trial
  const result = source({ kind: 'trial', reportId: report.id, variant, repeat }, variant + ' · 第 ' + repeat + ' 次 · ' + report.title.slice(0, 128), context)
  result.personal = report.personal
  return result
}

function fromEvents(events: EventEnvelope[], invocation?: Invocation): ReplayContext {
  const rows = events.filter((e): e is EventEnvelope<'harness.message'> => e.type === 'harness.message')
  const input = rows.find(e => e.data.role === 'user')
  const output = [...rows].reverse().find(e => e.data.role === 'assistant')
  const rec = new ReplayRecorder({
    invocationId: invocation?.id, role: invocation?.agentRole, harness: invocation?.harness, recipeKey: invocation?.recipeKey,
    model: invocation?.reported?.model ?? invocation?.model.resolved, attempt: invocation?.attempt,
  })
  if (!invocation && !input) return rec.context
  const step = rec.begin({ model: '', messages: input ? [{ role: 'user', content: input.data.text }] : [] }, 'events', invocation?.at ?? input!.ts)
  if (!input?.data.text || (invocation && !invocation.outcome)) step.incomplete = true
  step.warning = '仅从事件恢复本次提问，缺少完整系统提示、工具定义与历史'
  rec.finish(step, output ? { role: 'assistant', content: output.data.text } : undefined, invocation?.usage, invocation?.error, invocation?.durationMs)
  return rec.context
}

function signal(step: ReplayStep, label: string, detail?: string, seq?: number) {
  ;(step.signals ??= []).push({ label, detail, seq })
}

function annotate(steps: ReplayStep[], events: EventEnvelope[], invocation?: Invocation) {
  const last = steps.at(-1)
  if (!last) return
  const redact = replayRedactor()
  for (const event of events) {
    if (event.type === 'harness.tool_call') {
      const tool = event.data as EventPayloads['harness.tool_call']
      const target = steps.find(s => s.output?.toolCalls?.some(t => t.id === tool.callId))
        ?? [...steps].reverse().find(s => s.at <= event.ts) ?? last
      ;(target.toolSeqs ??= []).push(event.seq)
      if (tool.ok !== false || tool.phase === 'start') continue
      if (tool.callId) (target.failedCalls ??= []).push(tool.callId)
      signal(target, '工具失败 · ' + redact(tool.tool), redact(tool.output ?? '').slice(0, 400), event.seq)
    } else if (event.type === 'output.invalid') {
      signal(last, '输出校验失败', redact((event.data as EventPayloads['output.invalid']).errors.join('，')).slice(0, 500), event.seq)
    } else if (event.type === 'context.compacted') {
      const info = event.data as EventPayloads['context.compacted']
      signal(steps.find(s => s.at >= event.ts) ?? last, '上下文压缩', info.beforeTokens + ' → ' + info.afterTokens + ' tokens', event.seq)
    }
  }
  if (invocation?.outcome && invocation.outcome !== 'ok' && !last.error) last.error = redact(invocation.error ?? '调用中止').slice(0, 500)
}

async function followupContext(stores: ProjectStores, runId: string, turn: NodeFollowupTurn) {
  const saved = await readInvocationContext(stores.meshonalDir, runId, turn.id)
  if (saved) return saved
  const rec = new ReplayRecorder({ invocationId: turn.id, role: '节点追问', harness: turn.harness, model: turn.model })
  const step = rec.begin({ model: '', messages: [{ role: 'user', content: turn.userText }] }, 'events', turn.createdAt)
  step.warning = '仅恢复了追问文字，未记录执行器历史' + (turn.images?.length ? '和图片输入' : '')
  if (turn.images?.length || !turn.userText) step.incomplete = true
  rec.finish(step, { role: 'assistant', content: turn.reply }, turn.usage, turn.error)
  return rec.context
}

export async function nodeLabSource(stores: ProjectStores, origin: Extract<LabOrigin, { kind: 'node' }>): Promise<LabSource> {
  const { nodeId, runId } = origin
  assertRunId(runId)
  assertNodeId(nodeId)
  const state = await stores.runs.get(runId)
  if (!state || !Object.hasOwn(state.nodes, nodeId)) throw new Error('运行或节点不存在')
  const events = await stores.events.read(runId, { nodeId })
  const { invocations } = await nodeQuality(stores, runId, nodeId, events)
  const context: ReplayContext = { steps: [], parts: {} }
  const byId = new Map<string, EventEnvelope[]>()
  for (const event of events) {
    const id = event.actor.type === 'agent' ? event.actor.invocationId : undefined
    if (!id) continue
    if (!byId.has(id)) byId.set(id, [])
    byId.get(id)!.push(event)
  }
  let bytes = 0
  for (const invocation of invocations) {
    const rows = byId.get(invocation.id) ?? []
    const part = await readInvocationContext(stores.meshonalDir, runId, invocation.id) ?? fromEvents(rows, invocation)
    bytes += Buffer.byteLength(JSON.stringify(part))
    if (bytes > 24 * 1024 * 1024) {
      context.warning = '此节点快照总量过大，已省略后续调用'
      break
    }
    for (const s of part.steps) s.seq = rows[0]?.seq
    annotate(part.steps, rows, invocation)
    if (part.warning) context.warning = part.warning
    Object.assign(context.parts, part.parts)
    context.steps.push(...part.steps)
  }
  if (!invocations.length) {
    const legacy = fromEvents(events)
    annotate(legacy.steps, events)
    Object.assign(context, legacy)
  }
  const followups = await nodeFollowupStore(stores, runId, nodeId).read()
  const redact = replayRedactor()
  for (const turn of followups?.turns ?? []) {
    if (turn.status === 'running') continue
    const part = await followupContext(stores, runId, turn)
    bytes += Buffer.byteLength(JSON.stringify(part))
    if (bytes > 24 * 1024 * 1024) { context.warning = '此节点快照总量过大，已省略后续追问'; break }
    const last = part.steps.at(-1)!
    if (turn.error) last.error = redact(turn.error).slice(0, 500)
    for (const tool of turn.tools) {
      if (tool.ok === false) signal(part.steps.find(s => s.output?.toolCalls?.some(c => c.id === tool.id)) ?? last,
        '工具失败 · ' + redact(tool.tool), redact(tool.output ?? '').slice(0, 400))
    }
    if (part.warning) context.warning = part.warning
    Object.assign(context.parts, part.parts)
    context.steps.push(...part.steps)
  }
  context.steps.sort((a, b) => a.at.localeCompare(b.at))
  if (!context.steps.length) context.warning = '此节点还没有可读取的模型输入。可在执行结束后刷新，或选择其他节点。'
  return source(origin, nodeId + ' · ' + runId, context)
}

export async function messageLabSource(store: StewardStore, origin: Extract<LabOrigin, { kind: 'message' }>): Promise<LabSource> {
  const thread = await store.thread(origin.threadId)
  const all = await store.messages(thread.id)
  const index = all.findIndex(m => m.id === origin.messageId && m.threadId === thread.id && m.role === 'steward')
  const reply = all[index]
  if (!reply) throw new Error('回复不属于此会话或已删除')
  if (reply.status === 'streaming') throw new Error('回复还在生成，请在结束后打开回放')
  let context = await store.replayContext(reply.id)
  if (!context?.steps.length) {
    const user = all.slice(0, index).reverse().find(m => m.role === 'user')
    const agent = reply.author?.type === 'agent' ? reply.author : undefined
    const rec = new ReplayRecorder({ harness: agent?.harness, model: agent?.model, role: agent?.role })
    const step = rec.begin({ model: '', messages: user ? [{ role: 'user', content: user.text }] : [] }, 'events', reply.at)
    step.warning = reply.offline ? '历史离线回复，仅有原始提问' : '只保留了此前的用户提问，无法还原完整请求'
    if (!user?.text) step.incomplete = true
    rec.finish(step, { role: 'assistant', content: reply.text }, reply.usage, reply.error, reply.durationMs)
    context = rec.context
  }
  const redact = replayRedactor()
  const last = context.steps.at(-1)!
  for (const tool of reply.tools ?? []) {
    if (tool.ok !== false) continue
    const step = context.steps.find(s => s.output?.toolCalls?.some(c => c.id === tool.id))
      ?? context.steps.find(s => s.failedCalls?.length && s.output?.toolCalls?.some(c => c.name === tool.tool && s.failedCalls!.includes(c.id))) ?? last
    if (step.signals?.some(signal => signal.label === '工具失败 · ' + redact(tool.tool))) continue
    signal(step, '工具失败 · ' + redact(tool.tool), redact(typeof tool.output === 'string' ? tool.output : JSON.stringify(tool.output ?? '')).slice(0, 400))
  }
  if (reply.status === 'stopped') signal(last, '回复中止')
  if (reply.feedback?.rating === 'down') {
    const labels = new Map([['wrong', '回答有误'], ['missed', '漏掉重点'], ['verbose', '过于冗长'], ['bad_action', '操作不当']])
    const reason = reply.feedback.reason
    signal(last, '用户反馈不满意', reason && (labels.get(reason) ?? redact(reason)))
  }
  return source(origin, redact(thread.title), context)
}

export function promptLabSource(prompt: string): LabSource {
  if (!prompt.trim() || prompt.length > 64_000) throw new Error('实验输入须为 1 至 64000 个字符')
  const recorder = new ReplayRecorder()
  const step = recorder.begin({ model: '', messages: [{ role: 'user', content: prompt }] }, 'agent', '')
  const part = recorder.context.parts[step.messages[0]!]!
  if (part.kind !== 'message' || step.masked && part.value.content !== prompt) throw new Error('输入疑似包含凭据，请移除后重试')
  return source({ kind: 'prompt', prompt }, '自定义输入', recorder.context)
}
