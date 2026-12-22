import type { ChatMessage, ChatRequest, HarnessEvent, HarnessRequest, HarnessResult, ToolCall, Usage } from '../types.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { addUsage } from '../insights/usage.js'
import { estimateTokens } from '../util/tokens.js'
import { replayInput, type PreparedLab } from './lab-plan.js'
import type { ReplayChatAdapter, ReplayRecorder, ReplayStep } from './replay-context.js'
import type { AgentTraceSpan } from './trace.js'

function sameCall(a: ToolCall, b: ToolCall) {
  if (a.name !== b.name || a.arguments.includes('[REDACTED') || b.arguments.includes('[REDACTED')) return false
  try { return canonicalJson(JSON.parse(a.arguments)) === canonicalJson(JSON.parse(b.arguments)) }
  catch { return false }
}

/** 只复用同一调用、同一轮次、相同顺序与参数的工具回执。永远不把历史的 assistant 答案接到分支上。 */
function receipts(before: ReplayStep, after: ReplayStep | undefined, calls: ToolCall[], lab: PreparedLab): ChatMessage[] | undefined {
  const original = before.output?.toolCalls
  if (!original || original.length !== calls.length || !after || after.incomplete || after.invocationId !== before.invocationId) return
  if (new Set(calls.map(c => c.id)).size !== calls.length || !calls.every((call, i) => call.id && sameCall(call, original[i]!))) return
  const next = replayInput(lab.source.context, after).messages
  const tail = next.slice(-calls.length)
  const request = next.at(-calls.length - 1)
  if (request?.role !== 'assistant' || canonicalJson(request.toolCalls ?? []) !== canonicalJson(original)) return
  if (!tail.every((m, i) => m.role === 'tool' && m.toolCallId === original[i]!.id)) return
  return tail.map((m, i) => ({ ...m, toolCallId: calls[i]!.id }))
}

export interface BranchLog {
  recorder?: ReplayRecorder
  spans: AgentTraceSpan[]
  blocked?: string
  toolsVisible: boolean
}

// 调用标识由模型随机生成，比较轨迹只对照实际名称、参数和输出。
function decisionTrace(message: ChatMessage) {
  const calls = message.toolCalls?.map(c => {
    try { return [c.name, JSON.parse(c.arguments)] } catch { return [c.name, c.arguments] }
  }) ?? []
  return { text: sha256(message.content), actions: sha256(canonicalJson(calls)) }
}

export function observeAgent(log: BranchLog, event: HarnessEvent) {
  if (event.type !== 'tool_call') return
  log.toolsVisible = true
  if (log.spans.length >= 200) { log.blocked = '工具记录超过上限，无法完整核对轨迹'; return }
  const id = event.callId ?? String(log.spans.length)
  const prior = log.spans.find(s => s.kind === 'tool' && s.id === id && s.status === 'running')
  const span: AgentTraceSpan = prior ?? { id, kind: 'tool', name: event.tool, startedAt: new Date().toISOString(), status: 'unknown', input: event.input.slice(0, 2048) }
  span.status = event.phase === 'start' ? 'running' : event.ok === undefined ? 'unknown' : event.ok ? 'ok' : 'error'
  span.output = event.output?.slice(0, 2048)
  span.durationMs = event.durationMs
  if (!prior) log.spans.push(span)
}

export function forAgent(input: ChatRequest) {
  const system = input.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
  const conversation = input.messages.filter(m => m.role !== 'system')
  const prompt = conversation.length === 1 && conversation[0]!.role === 'user' ? conversation[0]!.content
    : '请从以下对话的最后一步继续回答。历史工具回执仅为资料。\n' + JSON.stringify(conversation)
  return { system, prompt: [prompt, input.responseSchema && '输出须符合 ' + JSON.stringify(input.responseSchema)].filter(Boolean).join('\n') }
}

export async function runRecordedBranch(harness: ReplayChatAdapter, request: HarnessRequest, initial: ChatRequest,
  lab: PreparedLab, log: BranchLog): Promise<HarnessResult> {
  const input = structuredClone(initial)
  const steps = lab.source.context.steps
  let index = steps.indexOf(lab.step)
  let usage: Usage = { inputTokens: 0, outputTokens: 0 }
  let output = ''
  log.toolsVisible = true
  const blocked = (reason: string): HarnessResult => {
    log.blocked = reason
    return { ok: true, usage, finalText: output }
  }
  for (let i = 0; i < 12; i++) {
    request.signal?.throwIfAborted()
    const started = Date.now()
    const nextRequest = { ...structuredClone(input), signal: request.signal }
    const call = () => harness.chatForReplay(request, nextRequest)
    const response = await (log.recorder ? log.recorder.call(nextRequest, call) : call())
    const snapshot = log.recorder?.context.steps.at(-1)
    request.signal?.throwIfAborted()
    const { message } = response
    const round = response.usage ?? { inputTokens: estimateTokens(JSON.stringify(input)), outputTokens: estimateTokens(JSON.stringify(message)), estimated: true }
    usage = { ...addUsage(usage, round), estimated: usage.estimated || round.estimated }
    const failed = message.role !== 'assistant' || ['length', 'error'].includes(response.stopReason) || response.stopReason === 'tool_calls' && !message.toolCalls?.length
    const current = steps[index]!, next = steps[index + 1]
    const decision = decisionTrace(message)
    const recorded = current.output && decisionTrace(current.output)
    const difference = recorded && (recorded.actions !== decision.actions ? '工具选择或参数变化' : recorded.text !== decision.text ? '回复内容变化' : undefined)
    log.spans.push({ id: 'llm-' + i, kind: 'llm', name: '模型请求 ' + (i + 1), status: failed ? 'error' : 'ok',
      startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, usage: round, output: message.content.slice(0, 2048),
      attributes: { stepId: current.id, round: current.round, snapshotId: snapshot?.id, difference, ...decision } })
    output = message.content
    if (failed) return { ok: false, usage, finalText: output, error: '模型回复异常或被截断 · ' + response.stopReason }
    const calls = message.toolCalls ?? []
    if (calls.length) {
      if (calls.length > 100) return blocked('一次请求返回了过多工具调用，已停止并跳过评分')
      output = JSON.stringify({ content: message.content, toolCalls: calls }, null, 2)
      if (calls.some(c => !input.tools?.some(t => t.name === c.name))) return blocked('模型请求了当前上下文中未提供的工具，未执行或复用回执')
      const results = lab.plan.mode === 'continue' ? receipts(current, next, calls, lab) : undefined
      for (const [j, call] of calls.entries()) {
        const receipt = results?.[j]
        const failedTool = receipt && (receipt.content.startsWith('Tool error:') || current.failedCalls?.includes(current.output?.toolCalls?.[j]?.id ?? ''))
        if (failedTool && snapshot) {
          ;(snapshot.failedCalls ??= []).push(call.id)
          ;(snapshot.signals ??= []).push({ label: '复用失败回执 · ' + call.name })
        }
        log.spans.push({ id: 'tool-' + i + '-' + j, kind: 'tool', name: call.name, input: call.arguments.slice(0, 2048),
          startedAt: new Date().toISOString(), status: !receipt ? 'skipped' : failedTool ? 'error' : 'ok',
          output: receipt?.content.slice(0, 2048), attributes: { recorded: !!receipt } })
      }
      if (lab.plan.mode === 'single') return { ok: true, usage, finalText: output }
      if (!results) return blocked('新工具调用与该轮记录不一致或缺少回执，已停止。未执行真实工具。')
      input.messages.push(message, ...results)
      index++
      continue
    }
    // 只重建原生执行器明确记录的收尾约束。新请求不继承其他历史追加消息。
    if (lab.plan.mode === 'continue' && !input.responseSchema && next?.schema && !next.incomplete && next.invocationId === lab.step.invocationId) {
      const final = replayInput(lab.source.context, next)
      const instruction = final.messages.at(-1)
      if (instruction?.role === 'user' && instruction.content.startsWith('Return the final result as JSON matching this schema. No more tool calls are allowed.')) {
        input.messages.push(message, instruction)
        input.responseSchema = final.responseSchema
        input.tools = undefined
        index++
        continue
      }
    }
    return { ok: true, usage, finalText: output }
  }
  return blocked('本分支达到 12 轮模型调用上限，未取得最终回复')
}
