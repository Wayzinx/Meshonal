import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { mkdir, open, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { agentNotice, parseAcpSessionModels } from '@meshonal/harness'
import { inside } from './worker-path.js'

export interface WorkerHarnessEvent {
  type: 'started' | 'message' | 'tool_call' | 'usage'
  sessionId?: string
  model?: string
  effort?: string
  role?: 'assistant' | 'user' | 'system'
  text?: string
  tool?: string
  input?: string
  output?: string
  ok?: boolean
  phase?: 'start' | 'end'
  callId?: string
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number }
}

export interface AcpRunRequest {
  inputDir?: string
  command: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  prompt: string
  model?: string
  effort?: string
  sessionId?: string
  readOnly?: boolean
  timeoutMs: number
  signal: AbortSignal
  onEvent: (event: WorkerHarnessEvent) => void
}

export interface AcpRunOutcome {
  status: 'succeeded' | 'failed'
  result: string
  finalText: string
  sessionId?: string
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number }
}

const rec = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const str = (value: unknown): string | undefined => typeof value === 'string' && value.length ? value : undefined
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined

function clipSummary(text: string, maxBytes = 16 * 1024): string {
  const trimmed = text.trim()
  if (Buffer.byteLength(trimmed) <= maxBytes) return trimmed
  const prefix = Buffer.from(trimmed).subarray(0, maxBytes - 40).toString('utf8')
  return `${prefix}\n… (输出已截断)`
}

async function safeTargetInside(root: string, rawPath: string): Promise<string | undefined> {
  if (!rawPath || rawPath.includes('\0')) return undefined
  const target = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
  const resolved = await realpath(target).catch(async () => {
    const parent = await realpath(dirname(target)).catch(() => undefined)
    return parent ? resolve(parent, target.slice(dirname(target).length + 1)) : undefined
  })
  return resolved && inside(root, resolved) ? resolved : undefined
}

/**
 * 纯 Node 内置模块实现的轻量 ACP v1（stdio JSON-RPC 2.0）客户端。
 * 供单文件零依赖 meshonal-link.mjs 在远端 Mac/Linux 上运行 Antigravity 及任意 ACP Agent。
 */
export async function runAcpAgent(req: AcpRunRequest): Promise<AcpRunOutcome> {
  if (req.signal.aborted) return { status: 'failed', result: 'Worker 已停止；任务未运行。', finalText: '' }
  const [bin, ...args] = req.command
  if (!bin) return { status: 'failed', result: 'ACP 启动命令为空。', finalText: '' }
  const root = await realpath(req.cwd)
  const inputs = req.inputDir ? await realpath(req.inputDir) : undefined
  async function target(raw: string, write: boolean) {
    const path = resolve(root, raw)
    const frozen = inputs && await safeTargetInside(inputs, path)
    if (frozen) return write ? undefined : frozen
    return safeTargetInside(root, raw)
  }
  return new Promise<AcpRunOutcome>((resolveRun) => {
    const child = spawn(bin, args, { cwd: root, env: req.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let nextId = 1
    let settled = false
    let sessionId = req.sessionId
    let finalText = ''
    let stderrText = ''
    let usage: AcpRunOutcome['usage']
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

    const send = (payload: object) => {
      if (child.stdin.destroyed || !child.stdin.writable) return
      try { child.stdin.write(`${JSON.stringify(payload)}\n`) } catch {}
    }
    const call = (method: string, params: object, timeoutMs = 30_000): Promise<unknown> => new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`ACP ${method} 超时`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      send({ jsonrpc: '2.0', id, method, params })
    })
    const reply = (id: unknown, result: unknown) => send({ jsonrpc: '2.0', id, result })
    const replyError = (id: unknown, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } })

    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return
      try { process.kill(-child.pid, sig) } catch {}
    }

    const done = (outcome: AcpRunOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(runTimer)
      req.signal.removeEventListener('abort', onAbort)
      for (const item of pending.values()) item.reject(new Error('ACP 连接已关闭'))
      pending.clear()
      killGroup('SIGTERM')
      void delay(500).then(() => { killGroup('SIGKILL'); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy() })
      resolveRun(outcome)
    }

    const onAbort = () => {
      if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      void delay(800).then(() => done({ status: 'failed', result: 'Worker 已停止或租约丢失；任务已取消。', finalText }))
    }
    const runTimer = setTimeout(() => {
      if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      void delay(800).then(() => done({ status: 'failed', result: 'ACP Agent 执行超时。', finalText }))
    }, req.timeoutMs)
    req.signal.addEventListener('abort', onAbort, { once: true })

    child.stdin.on('error', () => done({ status: 'failed', result: 'ACP 输入管道已关闭', finalText }))
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrText.length < 4096) stderrText += chunk.toString('utf8')
    })
    child.on('error', (error) => done({ status: 'failed', result: `无法启动 ACP Agent：${error.message}`, finalText }))
    child.once('close', (code, exitSig) => {
      if (!settled) {
        const detail = stderrText.trim().slice(0, 500)
        done({
          status: 'failed',
          result: `ACP Agent 异常退出（${exitSig ?? code ?? 'unknown'}）${detail ? `：${detail}` : ''}`,
          finalText,
          sessionId,
          usage,
        })
      }
    })

    const handleServerRequest = async (id: unknown, method: string, params: Record<string, unknown>) => {
      if (method === 'session/request_permission') {
        const options = Array.isArray(params.options) ? params.options.map(rec) : []
        const allow = options.find(o => o.kind === 'allow_once') ?? options.find(o => o.kind === 'allow_always')
        const reject = options.find(o => o.kind === 'reject_once') ?? options.find(o => o.kind === 'reject_always')
        const toolCall = rec(params.toolCall)
        const locations = Array.isArray(toolCall.locations) ? toolCall.locations.map(l => str(rec(l).path)).filter((p): p is string => !!p) : []
        const kind = str(toolCall.kind) ?? ''
        const isWrite = /write|edit|delete|execute|shell|terminal/i.test(kind)
        let permitted = Boolean(allow) && !(req.readOnly && isWrite)
        for (const loc of locations) {
          if (!await target(loc, isWrite || kind !== 'read')) permitted = false
        }
        const chosen = permitted ? allow : reject
        reply(id, { outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' } })
        return
      }
      if (method === 'fs/read_text_file') {
        const safe = await target(str(params.path) ?? '', false)
        if (!safe) { replyError(id, -32602, '拒绝读取工作目录之外的文件'); return }
        try {
          const content = await readFile(safe, 'utf8')
          reply(id, { content })
        } catch (error) { replyError(id, -32000, error instanceof Error ? error.message : '读取文件失败') }
        return
      }
      if (method === 'fs/write_text_file') {
        if (req.readOnly) { replyError(id, -32602, '只读模式拒绝写文件'); return }
        const safe = await target(str(params.path) ?? '', true)
        if (!safe || typeof params.content !== 'string') { replyError(id, -32602, '拒绝写入工作目录之外的文件'); return }
        try {
          await mkdir(dirname(safe), { recursive: true })
          const handle = await open(safe, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644)
          try { await handle.writeFile(params.content, 'utf8') } finally { await handle.close() }
          reply(id, {})
        } catch (error) { replyError(id, -32000, error instanceof Error ? error.message : '写入文件失败') }
        return
      }
      replyError(id, -32601, `Method not found: ${method}`)
    }

    let replaying = false
    // 没有许可、额度用完时 agent 也报正常结束，只把原因当最后一句话写出来
    let notice: string | undefined
    const handleUpdate = (params: Record<string, unknown>) => {
      if (replaying || (params.sessionId !== undefined && params.sessionId !== sessionId)) return
      const update = rec(params.update)
      const kind = str(update.sessionUpdate) ?? str(update.type)
      if (kind === 'agent_message_chunk' || kind === 'agent_message') {
        const content = rec(update.content)
        const text = str(content.text) ?? str(update.text)
        if (text) {
          notice = agentNotice(text)
          if (!notice) finalText += text
          req.onEvent({ type: 'message', role: notice ? 'system' : 'assistant', text })
        }
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        notice = undefined
        const callId = str(update.toolCallId) ?? str(update.id)
        const title = str(update.title) ?? str(update.name) ?? 'tool'
        const status = str(update.status)
        const phase: 'start' | 'end' = status === 'completed' || status === 'failed' || status === 'error' ? 'end' : 'start'
        req.onEvent({
          type: 'tool_call',
          tool: title,
          input: update.rawInput !== undefined ? JSON.stringify(update.rawInput).slice(0, 1000) : '',
          ...(phase === 'end' ? { output: update.rawOutput !== undefined ? JSON.stringify(update.rawOutput).slice(0, 1000) : undefined, ok: status !== 'failed' && status !== 'error' } : {}),
          phase,
          callId,
        })
      } else if (kind === 'usage_update') {
        const inputTokens = num(update.inputTokens) ?? num(rec(update.usage).inputTokens)
        const outputTokens = num(update.outputTokens) ?? num(rec(update.usage).outputTokens)
        if (inputTokens !== undefined && outputTokens !== undefined) {
          usage = { inputTokens, outputTokens }
          req.onEvent({ type: 'usage', usage })
        }
      }
    }

    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: Record<string, unknown>
      try { msg = rec(JSON.parse(trimmed)) } catch { return }
      if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!
        pending.delete(msg.id)
        if (msg.error) waiter.reject(new Error(str(rec(msg.error).message) ?? 'ACP 请求失败'))
        else waiter.resolve(msg.result)
        return
      }
      const method = str(msg.method)
      if (!method) return
      if (msg.id !== undefined) void handleServerRequest(msg.id, method, rec(msg.params))
      else if (method === 'session/update') handleUpdate(rec(msg.params))
    })

    void (async () => {
      try {
        const init = rec(await call('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'meshonal-link', version: '1.0.0' },
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: !req.readOnly }, terminal: false },
        }, 15_000))
        if (init.protocolVersion !== 1) throw new Error('ACP 协议版本不兼容，需要 v1')
        const caps = rec(init.agentCapabilities)
        const method = !sessionId ? 'session/new' : rec(caps.sessionCapabilities).resume ? 'session/resume' : caps.loadSession === true ? 'session/load' : undefined
        if (!method) throw new Error('设备未声明 ACP 续接能力，未启动新会话')
        replaying = method === 'session/load'
        const session = rec(await call(method, { ...(sessionId ? { sessionId } : {}), cwd: root, mcpServers: [] }, 15_000))
        replaying = false
        sessionId = str(session.sessionId) ?? sessionId
        if (!sessionId) throw new Error('ACP 未返回有效会话 ID')
        let options = session.configOptions
        for (const [category, value] of [['model', req.model], ['thought_level', req.effort]] as const) {
          if (!value) continue
          const option = Array.isArray(options) && options.map(rec).find(o => o.category === category && o.type === 'select')
          if (option && Array.isArray(option.options) && option.options.map(rec).flatMap(o => Array.isArray(o.options) ? o.options.map(rec) : [o]).some(o => o.value === value)) {
            if (option.currentValue === value) continue
            const reply = rec(await call('session/set_config_option', { sessionId, configId: option.id, value }))
            options = reply.configOptions
            if (Array.isArray(options) && options.map(rec).some(o => o.id === option.id && o.currentValue === value)) continue
          } else if (!option && category === 'model') {
            const models = rec(session.models).availableModels
            if (Array.isArray(models) && models.map(rec).some(m => m.modelId === value)) {
              await call('session/set_model', { sessionId, modelId: value }); continue
            }
          }
          throw new Error(`ACP 未确认 ${category}=${value}，未执行任务`)
        }
        req.onEvent({ type: 'started', sessionId, model: req.model, effort: req.effort })
        const promptResult = rec(await call('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: req.prompt }],
        }, req.timeoutMs))
        const stopReason = str(promptResult.stopReason)
        if (notice) {
          done({ status: 'failed', result: notice, finalText, sessionId, usage })
          return
        }
        if (stopReason !== 'end_turn') {
          done({ status: 'failed', result: `ACP 未正常结束：${stopReason ?? '缺少 stopReason'}`, finalText, sessionId, usage })
          return
        }
        const trimmed = finalText.trim()
        done({ status: 'succeeded', result: clipSummary(trimmed || 'ACP Agent 已完成任务。'), finalText: trimmed, sessionId, usage })
      } catch (error) {
        done({
          status: 'failed',
          result: clipSummary(`ACP 执行失败：${error instanceof Error ? error.message : String(error)}`),
          finalText,
          sessionId,
          usage,
        })
      }
    })()
  })
}

/** 握手要把整个 Agent 启动一遍：同一个程序握成功过，这段时间内不再重来。 */
const HANDSHAKE_TTL_MS = 5 * 60_000
const handshakes = new Map<string, number>()

/** 登记只握手；列模型才创建空会话，两者都不发 prompt。 */
export async function probeAcpAgent(command: string[], cwd: string, env: NodeJS.ProcessEnv, { fresh, signal }: { fresh?: boolean; signal?: AbortSignal } = {}) {
  const info = await stat(command[0]!).catch(() => undefined)
  const key = JSON.stringify([command, info?.size, info?.mtimeMs])
  if (!fresh && (handshakes.get(key) ?? 0) > Date.now()) return { state: 'auth_unknown' as const }
  try {
    await queryAcp(command, cwd, env, 10_000, true, signal)
    handshakes.set(key, Date.now() + HANDSHAKE_TTL_MS)
    return { state: 'auth_unknown' as const }
  } catch (error) { return { state: 'error' as const, reason: error instanceof Error ? error.message : 'ACP 握手失败' } }
}

export function listAcpModels(command: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  return queryAcp(command, cwd, env, 15_000, false, signal)
}

async function queryAcp(command: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, initializeOnly: boolean, signal?: AbortSignal): Promise<string[]> {
  const [bin, ...args] = command
  if (!bin) throw new Error('ACP 列模型缺少启动命令')
  if (signal?.aborted) throw new Error('Worker 已停止')
  const root = await realpath(cwd).catch(() => cwd)
  return new Promise<string[]>((resolveList, rejectList) => {
    const child = spawn(bin, args, { cwd: root, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let nextId = 1
    let settled = false
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

    let phase = 'initialize'
    let listed: string[] | undefined
    const done = (result: string[] | Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      for (const item of pending.values()) item.reject(new Error('closed'))
      pending.clear()
      try { child.stdin.end() } catch {}
      if (child.pid && child.exitCode === null) {
        try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
      }
      if (result instanceof Error) rejectList(result)
      else resolveList([...new Set(result.filter(id => id && id.length <= 128))].slice(0, 64))
    }

    const timer = setTimeout(() => done(listed ?? new Error(`ACP ${phase} 超时，设备未返回模型清单`)), timeoutMs)
    const onAbort = () => done(new Error('Worker 已停止'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const send = (payload: object) => {
      if (child.stdin.destroyed || !child.stdin.writable) return
      try { child.stdin.write(`${JSON.stringify(payload)}\n`) } catch {}
    }
    const call = (method: string, params: object) => new Promise<unknown>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      send({ jsonrpc: '2.0', id, method, params })
    })

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let msg: Record<string, unknown>
      try { msg = rec(JSON.parse(trimmed)) } catch { return }
      if (typeof msg.id === 'number' && !msg.method) {
        const entry = pending.get(msg.id)
        if (!entry) return
        pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(str(rec(msg.error).message) ?? 'ACP error'))
        else entry.resolve(msg.result)
      }
    })
    child.stderr.resume()
    child.stdin.on('error', () => done(listed ?? new Error(`ACP ${phase} 输入管道关闭`)))
    child.on('error', (error: NodeJS.ErrnoException) => done(new Error(`ACP 进程启动失败（${error.code ?? '未知原因'}）`)))
    child.on('close', (code, signal) => done(listed ?? new Error(`ACP ${phase} 前进程已退出（${signal ?? code}）`)))

    ;(async () => {
      try {
        const init = rec(await call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'meshonal-link', version: '1.0.0' } }))
        if (init.protocolVersion !== 1) throw new Error('ACP 协议版本不兼容，需要 v1')
        if (initializeOnly) { done([]); return }
        phase = 'session/new'
        const created = rec(await call('session/new', { cwd: root, mcpServers: [] }))
        const sessionId = str(created.sessionId)
        if (!sessionId) throw new Error('ACP 未返回有效会话 ID')
        const models = parseAcpSessionModels(created).map(model => model.id)
        listed = models
        const caps = rec(init.agentCapabilities)
        if (rec(caps.sessionCapabilities).close) {
          await call('session/close', { sessionId }).catch(() => {})
        }
        done(models)
      } catch {
        done(listed ?? new Error(`ACP ${phase} 失败，请检查设备上的 Agent、登录状态和协议版本`))
      }
    })()
  })
}
