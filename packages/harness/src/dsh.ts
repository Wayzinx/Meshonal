import { createHash } from 'node:crypto'
import type { HarnessAdapter, HarnessRequest, HarnessResult, Usage } from '@meshonal/core'
import { ParseState, object, string, number, readUsage, addUsage, promptWithInstructions } from './parse.js'
import type { EventSink, StreamParser } from './parse.js'
import { dshProvider, type ProviderInjection } from './provider-injection.js'
import { finalizeResult, runProcess } from './process.js'

export interface DshOptions { bin?: string; env?: Record<string, string>; probeTimeoutMs?: number }

function sessionId(value: unknown): string | undefined {
  const session = object(value)
  return string(value) ?? string(session.id) ?? string(session.sessionId) ?? string(session.session_id)
}

function contentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return undefined
  const texts = value.flatMap(entry => {
    const block = object(entry)
    return block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  })
  return texts.length ? texts.join('') : undefined
}

export function createDshParser(onEvent: EventSink = () => {}): StreamParser {
  const state = new ParseState(onEvent)
  let finalSeen = false
  let stepText = ''
  let usage: Usage | undefined
  let standaloneUsage: Usage | undefined
  let incompleteUsage = false
  const steps = new Set<string>()
  const pendingSteps = new Set<string>()
  const lastSteps = new Map<string, number>()
  return state.parser(data => {
    const session = sessionId(data.sessionId ?? data.session_id ?? data.session ?? (data.type === 'session' ? data.id : undefined))
    if (session !== undefined && session !== state.value.sessionId) state.started(session)
    if (data.type === 'session') {
      if (session === undefined) state.message(data)
    } else if (data.type === 'text' && typeof data.text === 'string') {
      stepText += data.text
      if (!finalSeen) state.value.finalText = stepText
      state.message(data.text, 'assistant')
    } else if (data.type === 'final' && typeof data.text === 'string') {
      finalSeen = true
      state.value.finalText = data.text
      state.message(data.text, 'assistant')
    } else if (data.type === 'assistant' || data.type === 'message') {
      const message = object(data.message)
      const role = data.type === 'assistant' ? 'assistant' : data.role ?? message.role
      const answer = contentText(message.content) ?? contentText(data.content) ?? string(data.text) ?? string(data.message) ?? string(message.text)
      if (role === 'assistant' && answer !== undefined) {
        if (!finalSeen) state.value.finalText = answer
        state.message(answer, 'assistant')
      } else state.message(data)
    } else if (data.type === 'usage') {
      const reported = readUsage(data.usage ?? data, true) ?? readUsage(data.usage ?? data)
      if (reported) {
        // 独立 usage 当作快照；有 step 用量时不与它相加，避免重复计费。
        standaloneUsage = reported
        onEvent({ type: 'usage', usage: reported })
      } else state.message(data)
    } else if (data.type === 'thinking') state.message(data.text ?? data)
    else if (data.type === 'tool_call') state.tool(data.callId, string(data.tool) ?? 'tool_call', data.input)
    else if (data.type === 'tool_result') state.toolResult(data.callId, data.result, data.status === 'completed', data)
    else if ((data.type === 'status' && (data.phase === 'step_start' || data.phase === 'turn_start'))
      || data.type === 'step_start' || data.type === 'turn_start') {
      // 一个 step 内的 text 是片段；新 step 尚未输出时保留上一条助手消息。
      stepText = ''
      if (data.phase === 'step_start' || data.type === 'step_start') {
        pendingSteps.add(`${String(data.turn ?? '')}:${number(data.step) ?? '?'}`)
      }
      state.message(data)
    } else if (data.type === 'status' && data.phase === 'step_end') {
      const step = number(data.step)
      const turn = String(data.turn ?? '')
      const key = step === undefined ? undefined : `${turn}:${step}`
      pendingSteps.delete(`${turn}:${step ?? '?'}`)
      if (key && steps.has(key)) return
      if (key) steps.add(key)
      if (step !== undefined) {
        const previous = lastSteps.get(turn) ?? 0
        if (step > previous + 1) incompleteUsage = true
        lastSteps.set(turn, step)
      }
      const stepUsage = readUsage(data.usage, true)
      if (!stepUsage) incompleteUsage = true
      else {
        usage = addUsage(usage ?? { inputTokens: 0, outputTokens: 0 }, stepUsage)
        onEvent({ type: 'usage', usage: stepUsage })
      }
    } else if (data.type === 'status' && data.phase === 'turn_end') {
      const reason = object(data.reason)
      if (reason.kind === 'error') state.fail(reason)
      else state.message(data)
    } else if (data.type === 'error') state.fail(data)
    else state.message(data)
  }, () => {
    const total = incompleteUsage || pendingSteps.size > 0 ? undefined : usage ?? standaloneUsage
    return { ...state.value, ...(total ? { usage: { ...total } } : {}) }
  })
}

/** 探测失败时 dsh 给的是整段 JSON（{"kind":"error","error":{...}}），换成用户能照着做的一句话。 */
export function dshOwnReason(error: string | undefined): string {
  if (!error) return 'DeepSeek 账号就绪状态未确认'
  if (error.includes('ACCOUNT_SIGN_IN_REQUIRED')) return '需要先登录 DeepSeek 账号'
  if (error.includes('MISSING_CREDENTIAL') || /no API key/i.test(error)) return '还没配置 DeepSeek API Key（DEEPSEEK_API_KEY）'
  if (error.includes('"code":"AUTH"') || /api key[^"]*is invalid/i.test(error)) return 'DeepSeek API Key 无效或已过期，请重新填写'
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(error)?.[1]
  return (message ?? error).split('\n')[0]!.slice(0, 200)
}

const APP_BIN = process.platform === 'darwin' ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' : undefined
const CACHE_MS = 10 * 60_000

export function createDshHarness(options: DshOptions = {}): HarnessAdapter {
  type Availability = Awaited<ReturnType<HarnessAdapter['available']>>
  let cache: { key: string; expires: number; value: Availability } | undefined
  let pending: { key: string; promise: Promise<Availability> } | undefined

  function candidates(req: HarnessRequest): string[] {
    if (options.bin) return [options.bin]
    return [...new Set([req.env?.DSH_BIN ?? process.env.DSH_BIN, 'dsh', APP_BIN].filter((bin): bin is string => Boolean(bin)))]
  }

  async function run(req: HarnessRequest, onEvent: EventSink): Promise<HarnessResult> {
    if (options.env && Object.keys(options.env).length) req = { ...req, env: { ...options.env, ...req.env } }
    let injection: ProviderInjection | undefined
    try {
      if (req.provider || req.model || req.effort || req.env?.DEEPSEEK_API_KEY) {
        injection = await dshProvider.prepare(req)
        req = { ...req, env: { ...req.env, ...injection.env } }
      }
      const args = ['--profile', 'headless', ...injection?.args ?? [], '--json']
      if (req.sessionId) args.push('--session-id', req.sessionId)
      args.push('-')
      const bins = candidates(req)
      for (const [index, bin] of bins.entries()) {
        const parser = createDshParser(onEvent)
        const proc = await runProcess(bin, args, req, { stdin: promptWithInstructions(req), onLine: parser.onLine })
        if (proc.spawnErrorCode === 'ENOENT' && index < bins.length - 1) continue
        return finalizeResult(req, parser.result(), proc)
      }
      throw new Error('DSH 可执行文件候选列表为空')
    } catch (error) {
      return finalizeResult(req, { ok: false, finalText: '', error: (error as Error).message }, { ok: true, stdout: '', stderr: '' })
    } finally { await injection?.cleanup?.() }
  }

  async function probe(): Promise<Availability> {
    const req = { prompt: '', cwd: process.cwd(), env: options.env, timeoutMs: options.probeTimeoutMs ?? 10_000 }
    const bins = candidates(req)
    for (const [index, bin] of bins.entries()) {
      const version = await runProcess(bin, ['--version'], req)
      if (version.spawnErrorCode === 'ENOENT' && index < bins.length - 1) continue
      if (!version.ok) return { ok: false, reason: version.error || version.stderr || 'DeepSeek Harness 不可用' }
      const result = await run({ ...req, prompt: 'Reply only OK.' }, () => {})
      if (result.ok) return { ok: true, ownReady: true }
      return { ok: true, ownReady: false, ownReason: dshOwnReason(result.error) }
    }
    return { ok: false, reason: '找不到 DeepSeek Harness' }
  }

  return {
    id: 'dsh',
    displayName: 'DeepSeek Harness',
    capabilities: {
      toolPhases: true, readOnly: false, modelOverride: true, effortOverride: true,
      resume: true, structuredOutput: false, toolEvents: true, usage: true, cost: false,
      compactionEvents: false, customProvider: true, providerProtocols: dshProvider.protocols, sandbox: false, mcp: false,
    },
    async available() {
      // 填了 / 换了 DeepSeek Key 要重新探测：键里带上 env 的指纹（只在内存里比较）
      const key = createHash('sha256').update(JSON.stringify([options.bin, process.env.DSH_BIN, process.env.PATH, options.env])).digest('hex')
      if (cache?.key === key && cache.expires > Date.now()) return cache.value
      if (pending?.key === key) return pending.promise
      const promise = probe().then(value => {
        cache = { key, expires: Date.now() + CACHE_MS, value }
        return value
      }).finally(() => { if (pending?.promise === promise) pending = undefined })
      pending = { key, promise }
      return promise
    },
    run,
  }
}
