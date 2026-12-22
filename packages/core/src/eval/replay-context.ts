import { AsyncLocalStorage } from 'node:async_hooks'
import type { ProjectStores } from '../interfaces.js'
import { join } from 'node:path'
import type { ChatMessage, ChatRequest, ChatResponse, ContextItem, HarnessAdapter, HarnessRequest, InvocationStart, ToolSpec, Usage } from '../types.js'
import { assertNoSymlinks, readJsonFile, writeFileIfAbsent } from '../store/fs-utils.js'
import { runDir } from '../store/paths.js'
import { sha256, canonicalJson } from '../util/hash.js'
import { collectSecrets, createRedactor, redactValue } from '../util/redact.js'
import { redactSecretLeaks } from '../util/secret-leak.js'
import { estimateTokens } from '../util/tokens.js'

export type ReplayPart =
  | { kind: 'message'; value: ChatMessage; tokens: number }
  | { kind: 'tools'; value: ToolSpec[]; tokens: number }
  | { kind: 'schema'; value: Record<string, unknown>; tokens: number }

export interface ReplayStep {
  id: string
  at: string
  round: number
  level: 'model' | 'agent' | 'events'
  harness?: string
  model?: string
  role?: string
  attempt?: number
  invocationId?: string
  recipeKey?: string
  seq?: number
  toolSeqs?: number[]
  failedCalls?: string[]
  messages: string[]
  tools?: string
  schema?: string
  temperature?: number
  maxOutputTokens?: number
  usage?: Usage
  output?: ChatMessage
  durationMs?: number
  error?: string
  warning?: string
  masked?: boolean
  incomplete?: boolean
  items?: ContextItem[]
  signals?: Array<{ label: string; detail?: string; seq?: number }>
}

export interface ReplayContext {
  steps: ReplayStep[]
  /** 相同的历史消息、工具表和结构约束只存一次，避免多轮对话按轮次平方增长。 */
  parts: Record<string, ReplayPart>
  warning?: string
}

export interface ReplayChatAdapter extends HarnessAdapter {
  /** 只请求模型，工具调用交给回放器匹配历史回执。 */
  chatForReplay(request: HarnessRequest, input: ChatRequest): Promise<ChatResponse>
}

export function replayRedactor(secrets = collectSecrets()) {
  const mask = createRedactor(secrets)
  return (value: string) => mask(redactSecretLeaks(value).text)
    .replace(/^(\s*(?:cookie|set-cookie)\s*:\s*)[^\n\r]+/gim, '$1[REDACTED]')
    .replace(/((?:^|[^\w])"?(?:authorization|cookie|set-cookie|x-api-key|api[_-]?key|password|access[_-]?token|secret|token)"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|(?:Bearer\s+|Basic\s+)?[^\s,;}]+)/gi,
      (_, prefix: string, raw: string) => prefix + (raw.startsWith('"') ? '"[REDACTED]"' : '[REDACTED]'))
}

export function labRedactor(stores: ProjectStores) {
  return replayRedactor(collectSecrets(undefined, stores.config.providers))
}

type CaptureInfo = Pick<ReplayStep, 'harness' | 'role' | 'model' | 'attempt' | 'invocationId' | 'recipeKey'>
const observing = new AsyncLocalStorage<ReplayRecorder>()
const maxBytes = 4 * 1024 * 1024

export class ReplayRecorder {
  readonly context: ReplayContext = { steps: [], parts: {} }
  private bytes = 0
  private readonly redact: (text: string) => string
  constructor(private readonly info: CaptureInfo = {}, secrets?: string[]) {
    this.redact = replayRedactor(secrets)
  }

  observe<T>(run: () => Promise<T>): Promise<T> {
    return observing.run(this, run)
  }

  private put(part: ReplayPart, step: ReplayStep) {
    const json = canonicalJson(part)
    const hash = sha256(json)
    if (this.context.parts[hash]) return hash
    this.bytes += Buffer.byteLength(json)
    if (this.bytes > maxBytes) {
      step.incomplete = true
      this.context.warning = '上下文记录超过容量上限，缺失内容的步骤只能查看'
      return undefined
    }
    this.context.parts[hash] = part
    return hash
  }

  begin(input: Omit<ChatRequest, 'signal'>, level: ReplayStep['level'], at = new Date().toISOString()): ReplayStep {
    const round = this.context.steps.length + 1
    const step: ReplayStep = {
      ...this.info, id: (this.info.invocationId ?? 'turn') + '.' + round, round, level, at,
      model: input.model || this.info.model, messages: [], temperature: input.temperature, maxOutputTokens: input.maxOutputTokens,
    }
    this.context.steps.push(step)
    try {
      this.recordInput(input, step)
    } catch {
      // 采集失败只限制回放，不改变业务调用结果或触发重试。
      step.incomplete = true
      this.context.warning = '部分输入未能记录，不完整的步骤只能查看'
    }
    return step
  }

  private clean<T>(step: ReplayStep, value: T) {
    return redactValue(value, raw => {
      const result = this.redact(raw)
      if (result !== raw || result.includes('[REDACTED')) step.masked = true
      return result
    })
  }

  private recordInput(input: Omit<ChatRequest, 'signal'>, step: ReplayStep) {
    for (const message of input.messages) {
      const value = this.clean(step, pickMessage(message))
      const key = this.put({ kind: 'message', value, tokens: estimateTokens(JSON.stringify(value)) }, step)
      if (key) step.messages.push(key)
    }
    if (input.tools) {
      const value = this.clean(step, input.tools.map(({ name, description, parameters }) => ({ name, description, parameters })))
      step.tools = this.put({ kind: 'tools', value, tokens: estimateTokens(JSON.stringify(value)) }, step)
    }
    if (input.responseSchema) {
      const value = this.clean(step, input.responseSchema)
      step.schema = this.put({ kind: 'schema', value, tokens: estimateTokens(JSON.stringify(value)) }, step)
    }
  }

  recordItems(items: ContextItem[]) {
    const step = this.context.steps[0]
    if (step) step.items = this.clean(step, items)
  }

  finish(step: ReplayStep, output?: ChatMessage, usage?: Usage, error?: string, durationMs?: number) {
    step.usage = usage
    step.durationMs = durationMs
    try {
      if (error) step.error = this.redact(error).slice(0, 1000)
      if (!output) return
      const safe = this.clean(step, pickMessage(output))
      const length = Buffer.byteLength(JSON.stringify(safe))
      if (length + this.bytes > maxBytes) {
        step.warning = '输出超过记录上限，未保留完整回复'
      } else {
        step.output = safe
        this.bytes += length
      }
    } catch {
      step.warning = '未能记录完整回复'
    }
  }

  async call(input: ChatRequest, invoke: () => Promise<ChatResponse>): Promise<ChatResponse> {
    const started = Date.now()
    const step = this.begin(input, 'model')
    try {
      const result = await invoke()
      this.finish(step, result.message, result.usage, result.stopReason === 'error' ? '模型请求失败' : result.stopReason === 'length' ? '输出达到长度上限' : undefined, Date.now() - started)
      return result
    } catch (e) {
      this.finish(step, undefined, undefined, e instanceof Error ? e.message : String(e), Date.now() - started)
      throw e
    }
  }
}

function pickMessage({ role, content, toolCalls, toolCallId }: ChatMessage): ChatMessage {
  return { role, content, toolCallId, toolCalls: toolCalls?.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })) }
}

/** 原生适配器传入最终组装的请求。其他业务的模型调用没有观察者时原样执行。 */
export function observeModelCall(input: ChatRequest, invoke: () => Promise<ChatResponse>): Promise<ChatResponse> {
  const collector = observing.getStore()
  return collector ? collector.call(input, invoke) : invoke()
}

export function invocationRecorder(invocation: InvocationStart, request: HarnessRequest, stores: ProjectStores) {
  return new ReplayRecorder({
    invocationId: invocation.id, attempt: invocation.attempt, role: invocation.agentRole, recipeKey: invocation.recipeKey,
    harness: invocation.harness, model: request.model,
  }, collectSecrets(request, stores.config.providers))
}

export function replayFingerprint(context: ReplayContext): string {
  return sha256(canonicalJson(context))
}

function recordingPath(root: string, runId: string, invocationId: string) {
  return join(runDir(root, runId), 'context', 'turns', sha256(invocationId) + '.json')
}

export async function saveInvocationContext(root: string, runId: string, invocationId: string, context: ReplayContext): Promise<void> {
  const path = recordingPath(root, runId, invocationId)
  await assertNoSymlinks(root, path)
  await writeFileIfAbsent(path, JSON.stringify({ fingerprint: replayFingerprint(context), context }))
}

export async function readInvocationContext(root: string, runId: string, invocationId: string): Promise<ReplayContext | undefined> {
  const path = recordingPath(root, runId, invocationId)
  await assertNoSymlinks(root, path)
  const saved = await readJsonFile<{ fingerprint: string; context: ReplayContext }>(path)
  if (!saved) return undefined
  if (saved.fingerprint !== replayFingerprint(saved.context) || saved.context.steps.some(step => step.invocationId !== invocationId)) {
    throw new Error('上下文快照校验失败，不能用作回放输入')
  }
  return saved.context
}
