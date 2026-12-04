import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import {
  AGENT_SETUP,
  describeInstall,
  formatLoginCommand,
  type AgentSetupState,
  type DeviceAgentKeyStatus,
} from '@meshonal/core/agent-setup'
import { runAcpAgent, type WorkerHarnessEvent } from './worker-acp.js'
import { inside, localCodex } from './worker-harness.js'
import {
  deviceAgentKeyStatuses,
  deviceAgentSecretEnv,
  probeAgentAuth,
  probeAgentVersion,
  usableDeviceRecipe,
} from './worker-setup.js'

const SUMMARY_BYTES = 16 * 1024
const FINAL_TEXT_BYTES = 240 * 1024
const DEFAULT_MAX_RUN_MS = 30 * 60 * 1000

export interface WorkerAgentCapability {
  harness: string
  displayName?: string
  transport: 'cli' | 'acp' | 'custom'
  available: boolean
  reason?: string
  version?: string
  models?: string[]
  state?: AgentSetupState
  installable?: 'npm' | 'script' | 'uv'
  installCommand?: string
  manual?: string
  keys?: DeviceAgentKeyStatus[]
  login?: { command: string; hint: string; supportsDeviceLogin?: boolean }
}

export interface DetectAgentsOptions {
  /** 是否把本机未安装但可自动/手动安装的内置 Agent 一并上报，供远端设备页一键安装（docs/design/42 §6）。 */
  includeMissing?: boolean
  /** 已按设备探测缓存的模型清单（harness → models）。 */
  cachedModels?: ReadonlyMap<string, string[]>
}

export interface CustomAgentSpec {
  id: string
  displayName?: string
  transport: 'cli' | 'acp'
  command: string[]
}

export interface AgentRunInput {
  prompt: string
  cwd: string
  model?: string
  effort?: string
  sessionId?: string
  systemAppend?: string
  readOnly?: boolean
  timeoutMs?: number
  signal: AbortSignal
  onEvent: (event: WorkerHarnessEvent) => void
}

export interface AgentRunOutcome {
  status: 'succeeded' | 'failed'
  result: string
  finalText?: string
  sessionId?: string
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number }
}

export type AgentRunner = (input: AgentRunInput) => Promise<AgentRunOutcome>

const rec = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const str = (value: unknown): string | undefined => typeof value === 'string' && value.length ? value : undefined
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined

function clipBytes(text: string, maxBytes: number): string {
  const trimmed = text.trim()
  if (Buffer.byteLength(trimmed) <= maxBytes) return trimmed
  const prefix = Buffer.from(trimmed).subarray(0, maxBytes - 40).toString('utf8')
  return `${prefix}\n… (输出已截断)`
}

/**
 * 原 PATH 之后补上常见的用户级安装目录（和 Hub 的 agentSearchPath 同一张表，docs/design/42）：
 * Link 常由 launchd / systemd 拉起，PATH 里没有 ~/.local/bin，厂商安装脚本和 Meshonal 自己装的 agent 恰好在这些目录。
 */
function userAgentDirs(): string[] {
  const home = homedir()
  return [join(process.env.MESHONAL_AGENTS_DIR || join(home, '.meshonal', 'agents'), 'bin'), join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
}

async function trustedPathDirs(cwd: string): Promise<string[]> {
  const dirs = await Promise.all([...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute), ...userAgentDirs()].map((p) => realpath(p).catch(() => undefined)))
  return [...new Set(dirs.filter((p): p is string => p !== undefined && !inside(cwd, p)))]
}

async function locateBinary(dirs: string[], cwd: string, name: string): Promise<string | undefined> {
  if (isAbsolute(name)) {
    const resolved = await realpath(name).catch(() => undefined)
    if (!resolved || inside(cwd, resolved)) return undefined
    const info = await stat(resolved).catch(() => undefined)
    if (!info?.isFile()) return undefined
    return await access(resolved, constants.X_OK).then(() => resolved, () => undefined)
  }
  for (const dir of dirs) {
    const file = await realpath(join(dir, name)).catch(() => undefined)
    if (!file || inside(cwd, file)) continue
    const info = await stat(file).catch(() => undefined)
    if (!info?.isFile()) continue
    if (await access(file, constants.X_OK).then(() => true, () => false)) return file
  }
  return undefined
}

function buildAgentEnv(trustedPath: string, home: string, extraKeys: string[] = [], harness?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: trustedPath,
    HOME: home,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    USER: process.env.USER,
    SHELL: process.env.SHELL,
  }
  for (const key of extraKeys) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  if (harness) Object.assign(env, deviceAgentSecretEnv(harness))
  return env
}

function spawnStreamCli(options: {
  bin: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  stdinText?: string
  timeoutMs: number
  signal: AbortSignal
  onLine: (line: string) => void
  finalize: (code: number | null, exitSignal: NodeJS.Signals | null, stderr: string) => AgentRunOutcome
}): Promise<AgentRunOutcome> {
  if (options.signal.aborted) return Promise.resolve({ status: 'failed', result: 'Worker 已停止；任务未运行。' })
  return new Promise((resolve) => {
    const child = spawn(options.bin, options.args, { cwd: options.cwd, env: options.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let failure: string | undefined
    let stderr = ''
    let stopping: Promise<void> | undefined
    const kill = (sig: NodeJS.Signals) => {
      if (!child.pid) return
      try { process.kill(-child.pid, sig) } catch {}
    }
    const stop = (reason: string) => {
      if (stopping) return
      failure = reason
      kill('SIGTERM')
      stopping = delay(1000).then(() => { kill('SIGKILL'); child.stdout.destroy(); child.stdin.destroy(); child.stderr.destroy() })
    }
    const onAbort = () => stop('Worker 已停止或租约丢失；请检查工作目录。')
    const timer = setTimeout(() => stop('Agent 执行超时；请检查工作目录。'), options.timeoutMs)
    options.signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => { failure ??= `无法启动本机 Agent：${error.message}` })
    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString('utf8') })
    const rl = createInterface({ input: child.stdout })
    rl.on('line', options.onLine)
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      void Promise.resolve(stopping).then(() => {
        if (failure) { resolve({ status: 'failed', result: failure }); return }
        resolve(options.finalize(code, exitSignal, stderr))
      })
    })
    if (options.stdinText !== undefined) child.stdin.end(options.stdinText)
    else child.stdin.end()
  })
}

function claudeRunner(bin: string, env: NodeJS.ProcessEnv): AgentRunner {
  return async (req) => {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--setting-sources', 'project,local']
    if (req.readOnly) args.push('--tools', 'Read,Grep,Glob')
    if (req.model) args.push('--model', req.model)
    if (req.effort) args.push('--effort', req.effort)
    if (req.sessionId) args.push('--resume', req.sessionId)
    if (req.systemAppend) args.push('--append-system-prompt', req.systemAppend)

    let sessionId = req.sessionId
    let finalText = ''
    let usage: AgentRunOutcome['usage']
    let isError = false
    let errorDetail = ''

    return spawnStreamCli({
      bin, args, cwd: req.cwd, env, stdinText: req.prompt,
      timeoutMs: req.timeoutMs ?? DEFAULT_MAX_RUN_MS, signal: req.signal,
      onLine: (line) => {
        if (!line.trim()) return
        let data: Record<string, unknown>
        try { data = rec(JSON.parse(line)) } catch { finalText += `${line}\n`; return }
        if (data.type === 'system' && data.subtype === 'init') {
          sessionId = str(data.session_id) ?? sessionId
          req.onEvent({ type: 'started', sessionId, model: str(data.model), effort: str(data.effort) })
        } else if (data.type === 'assistant') {
          const blocks = Array.isArray(rec(data.message).content) ? (rec(data.message).content as unknown[]) : []
          let chunk = ''
          for (const entry of blocks) {
            const block = rec(entry)
            if (block.type === 'text' && typeof block.text === 'string') {
              chunk += block.text
              req.onEvent({ type: 'message', role: 'assistant', text: block.text })
            } else if (block.type === 'tool_use') {
              req.onEvent({ type: 'tool_call', tool: str(block.name) ?? 'tool', input: JSON.stringify(block.input ?? '').slice(0, 1000), phase: 'start', callId: str(block.id) })
            }
          }
          if (chunk) finalText = chunk
        } else if (data.type === 'user') {
          const blocks = Array.isArray(rec(data.message).content) ? (rec(data.message).content as unknown[]) : []
          for (const entry of blocks) {
            const block = rec(entry)
            if (block.type === 'tool_result') {
              req.onEvent({ type: 'tool_call', tool: 'tool_result', input: '', output: String(block.content ?? '').slice(0, 1000), ok: block.is_error !== true, phase: 'end', callId: str(block.tool_use_id) })
            }
          }
        } else if (data.type === 'result') {
          sessionId = str(data.session_id) ?? sessionId
          if (typeof data.result === 'string') finalText = data.result
          const u = rec(data.usage)
          const inputTokens = num(u.input_tokens)
          const outputTokens = num(u.output_tokens)
          if (inputTokens !== undefined && outputTokens !== undefined) {
            usage = {
              inputTokens: inputTokens + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0),
              outputTokens,
              ...(num(u.cache_read_input_tokens) !== undefined ? { cachedTokens: num(u.cache_read_input_tokens) } : {}),
              ...(num(data.total_cost_usd) !== undefined ? { costUsd: num(data.total_cost_usd) } : {}),
            }
            req.onEvent({ type: 'usage', usage })
          }
          if (data.is_error === true) { isError = true; errorDetail = str(data.result) ?? 'Claude Code 返回错误' }
        }
      },
      finalize: (code, exitSignal, stderr) => {
        if (isError || code !== 0) {
          const msg = errorDetail || stderr.trim().slice(0, 500) || `Claude Code 运行失败（${exitSignal ?? code}）`
          return { status: 'failed', result: clipBytes(msg, SUMMARY_BYTES), finalText: clipBytes(finalText || msg, FINAL_TEXT_BYTES), sessionId, usage }
        }
        const trimmed = finalText.trim()
        return { status: 'succeeded', result: clipBytes(trimmed || 'Claude Code 已完成任务。', SUMMARY_BYTES), finalText: clipBytes(trimmed, FINAL_TEXT_BYTES), sessionId, usage }
      },
    })
  }
}

function piRunner(bin: string, env: NodeJS.ProcessEnv): AgentRunner {
  return async (req) => {
    const args = ['-p', '--mode', 'json']
    if (req.model) args.push('--model', req.model)
    const prompt = req.systemAppend ? `${req.systemAppend}\n\n${req.prompt}` : req.prompt
    let finalText = ''
    let usage: AgentRunOutcome['usage']
    return spawnStreamCli({
      bin, args, cwd: req.cwd, env, stdinText: prompt,
      timeoutMs: req.timeoutMs ?? DEFAULT_MAX_RUN_MS, signal: req.signal,
      onLine: (line) => {
        if (!line.trim()) return
        let data: Record<string, unknown>
        try { data = rec(JSON.parse(line)) } catch { finalText += `${line}\n`; return }
        if (data.type === 'session') req.onEvent({ type: 'started', sessionId: str(data.id) })
        else if (data.type === 'message_end' || data.type === 'message_update') {
          const msg = rec(data.message ?? rec(data.assistantMessageEvent).message)
          if (msg.role === 'assistant') {
            const parts = Array.isArray(msg.content) ? msg.content.map(rec) : []
            const text = parts.filter(p => p.type === 'text').map(p => str(p.text) ?? '').join('')
            if (text) { finalText = text; req.onEvent({ type: 'message', role: 'assistant', text }) }
            for (const call of parts.filter(p => p.type === 'toolCall')) {
              req.onEvent({ type: 'tool_call', tool: str(call.name) ?? 'tool', input: JSON.stringify(call.arguments ?? '').slice(0, 1000), phase: 'start', callId: str(call.id) })
            }
            const u = rec(msg.usage)
            const inputTokens = num(u.input)
            const outputTokens = num(u.output)
            if (inputTokens !== undefined && outputTokens !== undefined) {
              usage = { inputTokens, outputTokens, ...(num(rec(u.cost).total) !== undefined ? { costUsd: num(rec(u.cost).total) } : {}) }
              req.onEvent({ type: 'usage', usage })
            }
          }
        }
      },
      finalize: (code, exitSignal, stderr) => {
        if (code !== 0) {
          const msg = stderr.trim().slice(0, 500) || `Pi 运行失败（${exitSignal ?? code}）`
          return { status: 'failed', result: clipBytes(msg, SUMMARY_BYTES), finalText: clipBytes(finalText || msg, FINAL_TEXT_BYTES), usage }
        }
        const trimmed = finalText.trim()
        return { status: 'succeeded', result: clipBytes(trimmed || 'Pi 已完成任务。', SUMMARY_BYTES), finalText: clipBytes(trimmed, FINAL_TEXT_BYTES), usage }
      },
    })
  }
}

function openCodeRunner(bin: string, env: NodeJS.ProcessEnv): AgentRunner {
  return async (req) => {
    const prompt = req.systemAppend ? `${req.systemAppend}\n\n${req.prompt}` : req.prompt
    const args = ['run', '--format', 'json', prompt, ...(req.model ? ['--model', req.model] : [])]
    let finalText = ''
    let sessionId = req.sessionId
    let usage: AgentRunOutcome['usage']
    return spawnStreamCli({
      bin, args, cwd: req.cwd, env,
      timeoutMs: req.timeoutMs ?? DEFAULT_MAX_RUN_MS, signal: req.signal,
      onLine: (line) => {
        if (!line.trim()) return
        let data: Record<string, unknown>
        try { data = rec(JSON.parse(line)) } catch { finalText += `${line}\n`; return }
        const part = rec(data.part)
        if (data.type === 'step_start') { sessionId = str(data.sessionID) ?? sessionId; req.onEvent({ type: 'started', sessionId }) }
        else if (data.type === 'text' && typeof part.text === 'string') { finalText += part.text; req.onEvent({ type: 'message', role: 'assistant', text: part.text }) }
        else if (data.type === 'tool_use') {
          const state = rec(part.state)
          req.onEvent({ type: 'tool_call', tool: str(part.tool) ?? 'tool', input: JSON.stringify(state.input ?? '').slice(0, 1000), output: String(state.output ?? '').slice(0, 1000), ok: state.status === 'completed', phase: 'end' })
        } else if (data.type === 'step_finish') {
          const tokens = rec(part.tokens)
          const inputTokens = num(tokens.input)
          const outputTokens = num(tokens.output)
          if (inputTokens !== undefined && outputTokens !== undefined) {
            usage = { inputTokens, outputTokens, ...(num(part.cost) !== undefined ? { costUsd: num(part.cost) } : {}) }
            req.onEvent({ type: 'usage', usage })
          }
        }
      },
      finalize: (code, exitSignal, stderr) => {
        if (code !== 0) {
          const msg = stderr.trim().slice(0, 500) || `OpenCode 运行失败（${exitSignal ?? code}）`
          return { status: 'failed', result: clipBytes(msg, SUMMARY_BYTES), finalText: clipBytes(finalText || msg, FINAL_TEXT_BYTES), sessionId, usage }
        }
        const trimmed = finalText.trim()
        return { status: 'succeeded', result: clipBytes(trimmed || 'OpenCode 已完成任务。', SUMMARY_BYTES), finalText: clipBytes(trimmed, FINAL_TEXT_BYTES), sessionId, usage }
      },
    })
  }
}

function geminiRunner(bin: string, env: NodeJS.ProcessEnv): AgentRunner {
  return async (req) => {
    const prompt = req.systemAppend ? `${req.systemAppend}\n\n${req.prompt}` : req.prompt
    const args = ['-p', prompt, '--output-format', 'stream-json', '--yolo', ...(req.model ? ['--model', req.model] : [])]
    let finalText = ''
    let sessionId = req.sessionId
    let usage: AgentRunOutcome['usage']
    return spawnStreamCli({
      bin, args, cwd: req.cwd, env,
      timeoutMs: req.timeoutMs ?? DEFAULT_MAX_RUN_MS, signal: req.signal,
      onLine: (line) => {
        if (!line.trim()) return
        let data: Record<string, unknown>
        try { data = rec(JSON.parse(line)) } catch { finalText += `${line}\n`; return }
        if (data.type === 'init') { sessionId = str(data.session_id) ?? sessionId; req.onEvent({ type: 'started', sessionId, model: str(data.model) }) }
        else if (data.type === 'message' && data.role === 'assistant' && typeof data.content === 'string') {
          finalText = data.delta === true ? finalText + data.content : data.content
          req.onEvent({ type: 'message', role: 'assistant', text: data.content })
        } else if (data.type === 'tool_use') {
          req.onEvent({ type: 'tool_call', tool: str(data.tool_name) ?? 'tool', input: JSON.stringify(data.parameters ?? '').slice(0, 1000), phase: 'start', callId: str(data.tool_id) })
        } else if (data.type === 'tool_result') {
          req.onEvent({ type: 'tool_call', tool: 'tool_result', input: '', output: String(data.output ?? '').slice(0, 1000), ok: data.status === 'success', phase: 'end', callId: str(data.tool_id) })
        } else if (data.type === 'result') {
          const stats = rec(data.stats)
          const inputTokens = num(stats.input_tokens)
          const outputTokens = num(stats.output_tokens)
          if (inputTokens !== undefined && outputTokens !== undefined) {
            usage = { inputTokens, outputTokens }
            req.onEvent({ type: 'usage', usage })
          }
        }
      },
      finalize: (code, exitSignal, stderr) => {
        if (code !== 0) {
          const msg = stderr.trim().slice(0, 500) || `Gemini CLI 运行失败（${exitSignal ?? code}）`
          return { status: 'failed', result: clipBytes(msg, SUMMARY_BYTES), finalText: clipBytes(finalText || msg, FINAL_TEXT_BYTES), sessionId, usage }
        }
        const trimmed = finalText.trim()
        return { status: 'succeeded', result: clipBytes(trimmed || 'Gemini CLI 已完成任务。', SUMMARY_BYTES), finalText: clipBytes(trimmed, FINAL_TEXT_BYTES), sessionId, usage }
      },
    })
  }
}

function genericCliRunner(command: string[], env: NodeJS.ProcessEnv, label: string): AgentRunner {
  return async (req) => {
    const [bin, ...args] = command
    const prompt = req.systemAppend ? `${req.systemAppend}\n\n${req.prompt}` : req.prompt
    let out = ''
    return spawnStreamCli({
      bin: bin!, args, cwd: req.cwd, env, stdinText: prompt,
      timeoutMs: req.timeoutMs ?? DEFAULT_MAX_RUN_MS, signal: req.signal,
      onLine: (line) => { out += `${line}\n` },
      finalize: (code, exitSignal, stderr) => {
        if (code !== 0) {
          const msg = stderr.trim().slice(0, 500) || `${label} 运行失败（${exitSignal ?? code}）`
          return { status: 'failed', result: clipBytes(msg, SUMMARY_BYTES), finalText: clipBytes(out || msg, FINAL_TEXT_BYTES) }
        }
        const trimmed = out.trim()
        return { status: 'succeeded', result: clipBytes(trimmed || `${label} 已完成任务。`, SUMMARY_BYTES), finalText: clipBytes(trimmed, FINAL_TEXT_BYTES) }
      },
    })
  }
}

function acpRunner(command: string[], env: NodeJS.ProcessEnv): AgentRunner {
  return (req) => runAcpAgent({
    command,
    cwd: req.cwd,
    env,
    prompt: req.systemAppend ? `${req.systemAppend}\n\n${req.prompt}` : req.prompt,
    sessionId: req.sessionId,
    model: req.model, effort: req.effort,
    readOnly: req.readOnly,
    timeoutMs: req.timeoutMs ?? DEFAULT_MAX_RUN_MS,
    signal: req.signal,
    onEvent: req.onEvent,
  })
}

export function parseCustomAgents(cliFlags?: string[], envRaw = process.env.MESHONAL_WORKER_AGENTS): CustomAgentSpec[] {
  const specs: CustomAgentSpec[] = []
  if (envRaw?.trim()) {
    let parsed: unknown
    try { parsed = JSON.parse(envRaw) } catch { throw new Error('MESHONAL_WORKER_AGENTS 必须是合法的 JSON 数组') }
    if (!Array.isArray(parsed)) throw new Error('MESHONAL_WORKER_AGENTS 必须是 JSON 数组')
    for (const raw of parsed) {
      const item = rec(raw)
      const id = str(item.id)
      const transport = item.transport === 'acp' ? 'acp' : 'cli'
      const command = Array.isArray(item.command) && item.command.every(c => typeof c === 'string' && c.trim()) ? (item.command as string[]) : undefined
      if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || !command?.length) {
        throw new Error('MESHONAL_WORKER_AGENTS 条目格式不合法，需包含 id 和非空 command 数组')
      }
      specs.push({ id, displayName: str(item.displayName), transport, command })
    }
  }
  for (const flag of cliFlags ?? []) {
    const eq = flag.indexOf('=')
    if (eq <= 0) throw new Error(`--agent 参数格式应为 id=cmd 或 id=acp:cmd：${flag}`)
    const id = flag.slice(0, eq).trim()
    let rawCmd = flag.slice(eq + 1).trim()
    let transport: 'cli' | 'acp' = 'cli'
    if (rawCmd.startsWith('acp:')) { transport = 'acp'; rawCmd = rawCmd.slice(4).trim() }
    const command = rawCmd.split(/\s+/).filter(Boolean)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || !command.length) {
      throw new Error(`--agent 参数不合法：${flag}`)
    }
    specs.push({ id, transport, command })
  }
  return specs
}

function parseAntigravityEnv(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined
  if (raw.trim().startsWith('[')) {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.length && parsed.every(s => typeof s === 'string' && s.trim())) return parsed as string[]
    throw new Error('MESHONAL_WORKER_ANTIGRAVITY_CMD 数组格式不合法')
  }
  return raw.trim().split(/\s+/).filter(Boolean)
}

async function buildSetupMeta(harness: string, dirs: string[], resolvedBin?: string) {
  const spec = AGENT_SETUP[harness]
  if (!spec) return {}
  const keys = deviceAgentKeyStatuses(harness)
  const login = spec.login ? { command: formatLoginCommand(spec.login, resolvedBin), hint: spec.login.hint, ...(spec.login.supportsDeviceLogin ? { supportsDeviceLogin: true } : {}) } : undefined
  if (resolvedBin) {
    return {
      ...(keys.length ? { keys } : {}),
      ...(login ? { login } : {}),
    }
  }
  const recipe = await usableDeviceRecipe(spec, dirs)
  return {
    ...(recipe ? { installable: recipe.kind, installCommand: describeInstall(recipe) } : { manual: spec.manual ?? `这台设备上缺少安装 ${spec.displayName} 所需的工具（${spec.install.map(i => i.kind).join(' / ')}）` }),
    ...(keys.length ? { keys } : {}),
    ...(login ? { login } : {}),
  }
}

/** 定位本机某个 agent 的可执行路径或 ACP 启动命令（供 setup 指令执行使用）。 */
export async function locateAgentBinary(
  projectDir: string,
  harness: string,
  customSpecs: CustomAgentSpec[] = [],
): Promise<{ bin?: string; acpCommand?: string[]; dirs: string[] }> {
  const cwd = await realpath(projectDir)
  const dirs = await trustedPathDirs(cwd)
  const custom = customSpecs.find((c) => c.id === harness)
  if (custom) {
    const bin = await locateBinary(dirs, cwd, custom.command[0]!)
    if (bin) return { bin, ...(custom.transport === 'acp' ? { acpCommand: [bin, ...custom.command.slice(1)] } : {}), dirs }
    return { dirs }
  }
  if (harness === 'antigravity') {
    const envCmd = parseAntigravityEnv(process.env.MESHONAL_WORKER_ANTIGRAVITY_CMD)
    if (envCmd) {
      const bin = await locateBinary(dirs, cwd, envCmd[0]!)
      if (bin) return { bin, acpCommand: [bin, ...envCmd.slice(1)], dirs }
    }
    const acpBin = await locateBinary(dirs, cwd, 'antigravity-acp')
    if (acpBin) return { bin: acpBin, acpCommand: [acpBin], dirs }
    const agyBin = await locateBinary(dirs, cwd, 'agy')
    if (agyBin) return { bin: agyBin, acpCommand: [agyBin, 'acp'], dirs }
    return { dirs }
  }
  const spec = AGENT_SETUP[harness]
  if (!spec) return { dirs }
  const bin = await locateBinary(dirs, cwd, spec.bin)
  return { bin, dirs }
}

/**
 * 扫描当前 Mac / Linux 机器上项目目录之外的绝对 PATH，自动探测全部受支持 Agent 并构造执行器。
 * docs/design/42 §6：同时上报安装状态、登录态、可安装配方、密钥就绪状态与设备级缓存模型。
 */
export async function detectLocalAgents(
  projectDir: string,
  customSpecs: CustomAgentSpec[] = [],
  onlyHarness?: string,
  options: DetectAgentsOptions = {},
): Promise<{ capabilities: WorkerAgentCapability[]; runners: Map<string, AgentRunner> }> {
  const cwd = await realpath(projectDir)
  const home = await realpath(homedir())
  const dirs = await trustedPathDirs(cwd)
  const trustedPath = dirs.join(delimiter)
  const capabilities: WorkerAgentCapability[] = []
  const runners = new Map<string, AgentRunner>()
  const want = (id: string) => !onlyHarness || onlyHarness === 'auto' || onlyHarness === id
  const includeMissing = options.includeMissing ?? (onlyHarness === 'auto' || !onlyHarness)
  const modelsOf = (id: string) => {
    const list = options.cachedModels?.get(id)
    return list?.length ? list : undefined
  }

  const pushInstalled = async (
    harness: string,
    displayName: string,
    transport: 'cli' | 'acp',
    bin: string,
    env: NodeJS.ProcessEnv,
    runner: AgentRunner,
  ) => {
    const [version, auth, meta] = await Promise.all([
      probeAgentVersion(bin, env),
      probeAgentAuth(harness, bin, env, home),
      buildSetupMeta(harness, dirs, bin),
    ])
    const available = auth.state !== 'needs_login' && auth.state !== 'error'
    const models = modelsOf(harness)
    capabilities.push({
      harness,
      displayName,
      transport,
      available,
      state: auth.state,
      ...(auth.reason ? { reason: auth.reason } : {}),
      ...(version ? { version } : {}),
      ...(models ? { models } : {}),
      ...meta,
    })
    if (available) runners.set(harness, runner)
  }

  const pushMissing = async (harness: string, displayName: string, transport: 'cli' | 'acp', reason: string) => {
    if (!includeMissing && onlyHarness !== harness) return
    const meta = await buildSetupMeta(harness, dirs)
    capabilities.push({
      harness,
      displayName,
      transport,
      available: false,
      state: 'missing',
      reason,
      ...meta,
    })
  }

  // 1. Codex：完全复用 worker-harness.ts 既有的沙箱与环境隔离实现
  if (want('codex')) {
    const bin = await locateBinary(dirs, cwd, 'codex')
    if (bin) {
      const env = buildAgentEnv(trustedPath, home, ['OPENAI_API_KEY'], 'codex')
      await pushInstalled('codex', 'Codex', 'cli', bin, env, async (req) => {
        const run = await localCodex(req.cwd, { readOnly: req.readOnly, model: req.model, timeoutMs: req.timeoutMs })
        const prompt = req.systemAppend ? `${req.systemAppend}\n\n${req.prompt}` : req.prompt
        return run(prompt, req.signal)
      })
    } else {
      await pushMissing('codex', 'Codex', 'cli', '未在 PATH 中找到 codex')
    }
  }

  // 2. Claude Code
  if (want('claude-code')) {
    const bin = await locateBinary(dirs, cwd, 'claude')
    if (bin) {
      const env = buildAgentEnv(trustedPath, home, ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'], 'claude-code')
      await pushInstalled('claude-code', 'Claude Code', 'cli', bin, env, claudeRunner(bin, env))
    } else {
      await pushMissing('claude-code', 'Claude Code', 'cli', '未在 PATH 中找到 claude')
    }
  }

  // 3. Pi
  if (want('pi')) {
    const bin = await locateBinary(dirs, cwd, 'pi')
    if (bin) {
      const env = buildAgentEnv(trustedPath, home, ['PI_CODING_AGENT_DIR'], 'pi')
      await pushInstalled('pi', 'Pi', 'cli', bin, env, piRunner(bin, env))
    } else {
      await pushMissing('pi', 'Pi', 'cli', '未在 PATH 中找到 pi')
    }
  }

  // 4. OpenCode
  if (want('opencode')) {
    const bin = await locateBinary(dirs, cwd, 'opencode')
    if (bin) {
      const env = buildAgentEnv(trustedPath, home, [], 'opencode')
      await pushInstalled('opencode', 'OpenCode', 'cli', bin, env, openCodeRunner(bin, env))
    } else {
      await pushMissing('opencode', 'OpenCode', 'cli', '未在 PATH 中找到 opencode')
    }
  }

  // 5. Gemini CLI
  if (want('gemini-cli')) {
    const bin = await locateBinary(dirs, cwd, 'gemini')
    if (bin) {
      const env = buildAgentEnv(trustedPath, home, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], 'gemini-cli')
      await pushInstalled('gemini-cli', 'Gemini CLI', 'cli', bin, env, geminiRunner(bin, env))
    } else {
      await pushMissing('gemini-cli', 'Gemini CLI', 'cli', '未在 PATH 中找到 gemini')
    }
  }

  // 6. Antigravity（ACP v1：优先显式 MESHONAL_WORKER_ANTIGRAVITY_CMD，否则自动探测 antigravity-acp / agy）
  if (want('antigravity')) {
    const envCmd = parseAntigravityEnv(process.env.MESHONAL_WORKER_ANTIGRAVITY_CMD)
    let resolvedCmd: string[] | undefined
    if (envCmd) {
      const bin = await locateBinary(dirs, cwd, envCmd[0]!)
      if (bin) resolvedCmd = [bin, ...envCmd.slice(1)]
    } else {
      const acpBin = await locateBinary(dirs, cwd, 'antigravity-acp')
      if (acpBin) resolvedCmd = [acpBin]
      else {
        const agyBin = await locateBinary(dirs, cwd, 'agy')
        if (agyBin) resolvedCmd = [agyBin, 'acp']
      }
    }
    if (resolvedCmd) {
      const env = buildAgentEnv(trustedPath, home, [], 'antigravity')
      await pushInstalled('antigravity', 'Antigravity', 'acp', resolvedCmd[0]!, env, acpRunner(resolvedCmd, env))
    } else {
      await pushMissing('antigravity', 'Antigravity', 'acp', '未找到 antigravity-acp / agy，可设置 MESHONAL_WORKER_ANTIGRAVITY_CMD')
    }
  }

  // 7. 其余内置可管理 CLI Agent（docs/design/42：dsh / cursor-agent / trae / qwen-code / kimi-cli）
  const extraBuiltins: Array<{ id: string; extraEnv: string[] }> = [
    { id: 'dsh', extraEnv: ['DEEPSEEK_API_KEY'] },
    { id: 'cursor-agent', extraEnv: ['CURSOR_API_KEY'] },
    { id: 'trae', extraEnv: [] },
    { id: 'qwen-code', extraEnv: [] },
    { id: 'kimi-cli', extraEnv: [] },
  ]
  for (const item of extraBuiltins) {
    if (!want(item.id)) continue
    const spec = AGENT_SETUP[item.id]
    if (!spec) continue
    const bin = await locateBinary(dirs, cwd, spec.bin)
    if (bin) {
      const env = buildAgentEnv(trustedPath, home, item.extraEnv, item.id)
      await pushInstalled(item.id, spec.displayName, 'cli', bin, env, genericCliRunner([bin], env, spec.displayName))
    } else {
      await pushMissing(item.id, spec.displayName, 'cli', `未在 PATH 中找到 ${spec.bin}`)
    }
  }

  // 8. 自定义 Agent（--agent 或 MESHONAL_WORKER_AGENTS）
  for (const spec of customSpecs) {
    if (!want(spec.id)) continue
    const bin = await locateBinary(dirs, cwd, spec.command[0]!)
    const env = buildAgentEnv(trustedPath, home)
    if (bin) {
      const cmd = [bin, ...spec.command.slice(1)]
      const existing = capabilities.findIndex(c => c.harness === spec.id)
      const models = modelsOf(spec.id)
      const cap: WorkerAgentCapability = {
        harness: spec.id,
        displayName: spec.displayName ?? spec.id,
        transport: spec.transport,
        available: true,
        state: 'ready',
        ...(models ? { models } : {}),
      }
      if (existing >= 0) capabilities[existing] = cap
      else capabilities.push(cap)
      runners.set(spec.id, spec.transport === 'acp' ? acpRunner(cmd, env) : genericCliRunner(cmd, env, spec.displayName ?? spec.id))
    } else {
      capabilities.push({ harness: spec.id, displayName: spec.displayName ?? spec.id, transport: spec.transport, available: false, state: 'missing', reason: `未在安全 PATH 中找到 ${spec.command[0]}` })
    }
  }

  return { capabilities, runners }
}
