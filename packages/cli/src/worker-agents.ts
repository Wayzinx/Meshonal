import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { delimiter, isAbsolute } from 'node:path'
import type { DeviceModelReader } from './worker-model-cache.js'
import { claudeAccountHarnessId, claudeAccountLauncher, claudeAccountsDir, discoverClaudeAccounts, antigravityCommands, dshAppBin, deviceCatalogCommand, createRedactor, optionalDeviceAcp, optionalAcp } from '@meshonal/harness'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import {
  AGENT_SETUP,
  describeInstall,
  formatLoginCommand,
  type AgentSetupState,
  type DeviceAgentKeyStatus,
} from '@meshonal/core/agent-setup'
import { probeAcpAgent, runAcpAgent, type WorkerHarnessEvent } from './worker-acp.js'
import { inside, locateTrustedBinary as locateBinary, resolveTrustedPathDirs } from './worker-path.js'
import { codexFailure } from './worker-codex-provider.js'
import { builtinInvocation, builtinParser } from './worker-builtins.js'
import {
  deviceAgentKeyStatuses,
  deviceAgentEnv,
  listDeviceAgentModels,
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
  excludedDirs?: readonly string[]
  /** 账号级设备才可向机主展示个人 CCA 账号。 */
  personal?: boolean
  /** 人点了重新检测、刚装好或刚登录：不认之前成功过的握手。 */
  fresh?: boolean
  /** 停止时立刻结束探测；这时拿到的清单不完整，不能再用。 */
  signal?: AbortSignal
}

export interface CustomAgentSpec {
  id: string
  displayName?: string
  transport: 'cli' | 'acp'
  command: string[]
}

export interface AgentRunInput {
  inputDir?: string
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

function clipBytes(text: string, maxBytes: number): string {
  const trimmed = text.trim()
  if (Buffer.byteLength(trimmed) <= maxBytes) return trimmed
  const prefix = Buffer.from(trimmed).subarray(0, maxBytes - 40).toString('utf8')
  return `${prefix}\n… (输出已截断)`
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

function builtinRunner(id: string, bin: string, env: NodeJS.ProcessEnv, prefix: string[] = []): AgentRunner {
  return async req => {
    let cleanup: (() => Promise<void>) | undefined
    try {
      const { args, stdin, ...prepared } = await builtinInvocation(id, req, env)
      cleanup = prepared.cleanup
      const reported = new Set<string>()
      const parser = builtinParser(id, event => {
        if (event.type === 'compacted') return
        if (id === 'codex' && event.type === 'message' && event.role === 'system') {
          const text = codexFailure(event.text)
          if (text !== event.text) {
            if (!reported.has(text)) req.onEvent({ ...event, text })
            reported.add(text)
            return
          }
        }
        req.onEvent(event)
      })
      const redact = createRedactor(Object.entries(env).flatMap(([key, value]) => /KEY|TOKEN|SECRET/i.test(key) && value ? [value] : []))
      return await spawnStreamCli({ bin, args: [...prefix, ...args], stdinText: stdin, cwd: req.cwd, env,
        signal: req.signal, timeoutMs: req.timeoutMs ?? DEFAULT_MAX_RUN_MS, onLine: line => parser.onLine(redact(line)),
        finalize(code, exitSignal, stderr) {
          const { ok, error, finalText, sessionId, usage } = parser.result()
          const failed = code !== 0 || !ok || !finalText.trim()
          const detail = error || (prefix.length && code !== 0 ? 'CCA 启动或执行失败，请在本机检查所选账号。' : redact(stderr.trim())) || `${id} 未返回完整结果（${exitSignal ?? code}）`
          const failure = id === 'codex' ? codexFailure(detail) : detail
          return { status: failed ? 'failed' : 'succeeded',
            result: clipBytes(failed ? failure : finalText, SUMMARY_BYTES),
            finalText: clipBytes(finalText, FINAL_TEXT_BYTES), ...(id !== 'codex' && sessionId ? { sessionId } : {}), usage }
        },
      })
    } catch (error) { return { status: 'failed', result: error instanceof Error ? error.message : String(error) } }
    finally { await cleanup?.() }
  }
}

function genericCliRunner(command: string[], env: NodeJS.ProcessEnv, label: string): AgentRunner {
  return async (req) => {
    if (req.model || req.effort || req.sessionId || req.readOnly) return { status: 'failed', result: `${label} 是自定义 stdin CLI，没有声明选模、思考档位、续接或只读接口` }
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
    inputDir: req.inputDir,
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
  if (new Set(specs.map(spec => spec.id)).size !== specs.length) throw new Error('自定义 Agent ID 重复')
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

async function locateAntigravity(dirs: string[], cwd: string, extra: readonly string[]): Promise<string[] | undefined> {
  const explicit = parseAntigravityEnv(process.env.MESHONAL_WORKER_ANTIGRAVITY_CMD)
  for (const [name, ...args] of explicit ? [explicit] : antigravityCommands) {
    const bin = await locateBinary(dirs, cwd, name!, extra)
    if (bin) return [bin, ...args]
  }
  return undefined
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

async function accountLaunchers(cwd: string, dirs: string[], extra: readonly string[] = []) {
  const accounts = new Map<string, { name: string; bin?: string; prefix: string[] }>()
  const raw = claudeAccountsDir()
  if (!raw || !isAbsolute(raw)) return accounts
  const dir = await realpath(raw).catch(() => undefined)
  if (!dir || [cwd, ...extra].some(project => inside(project, dir))) return accounts
  const found = discoverClaudeAccounts(dir)
  if (!found.length) return accounts
  const shell = process.env.SHELL || userInfo().shell || '/bin/bash'
  const bin = isAbsolute(shell) ? await locateBinary(dirs, cwd, shell, extra) : undefined
  for (const { name } of found) {
    const [, ...prefix] = claudeAccountLauncher(name, shell)
    accounts.set(claudeAccountHarnessId(name), { name, bin, prefix })
  }
  return accounts
}

/** 定位本机某个 agent 的可执行路径或 ACP 启动命令（供 setup 指令执行使用）。 */
export async function locateAgentBinary(
  projectDir: string,
  harness: string,
  customSpecs: CustomAgentSpec[] = [], extra: readonly string[] = [], personal = false,
): Promise<{ bin?: string; acpCommand?: string[]; claudePrefix?: string[]; dirs: string[] }> {
  const cwd = await realpath(projectDir)
  const dirs = await resolveTrustedPathDirs(cwd, undefined, extra)
  if (personal && harness.startsWith('claude-code.') && !customSpecs.some(spec => spec.id === harness)) {
    const launcher = (await accountLaunchers(cwd, dirs, extra)).get(harness)
    return { bin: launcher?.bin, claudePrefix: launcher?.prefix, dirs }
  }
  return { ...await resolveAgent(dirs, cwd, harness, customSpecs, extra), dirs }
}

async function resolveAgent(dirs: string[], cwd: string, harness: string, customSpecs: CustomAgentSpec[], extra: readonly string[] = []): Promise<{ bin?: string; acpCommand?: string[] }> {
  const custom = customSpecs.find((c) => c.id === harness)
  if (custom) {
    const bin = await locateBinary(dirs, cwd, custom.command[0]!, extra)
    if (bin) return { bin, ...(custom.transport === 'acp' ? { acpCommand: [bin, ...custom.command.slice(1)] } : {}) }
    return {}
  }
  if (harness === 'antigravity') {
    const command = await locateAntigravity(dirs, cwd, extra)
    return command ? { bin: command[0], acpCommand: command } : {}
  }
  const preset = optionalAcp(harness)
  if (preset) {
    const bin = await locateBinary(dirs, cwd, preset.command[0], extra)
    return bin ? { bin, acpCommand: [bin, ...preset.command.slice(1)] } : {}
  }
  const spec = Object.hasOwn(AGENT_SETUP, harness) ? AGENT_SETUP[harness] : undefined
  if (!spec) return {}
  const names = harness === 'dsh' ? process.env.DSH_BIN ? [process.env.DSH_BIN] : [spec.bin, dshAppBin] : [spec.bin]
  for (const name of names) {
    const bin = name && await locateBinary(dirs, cwd, name, extra)
    if (bin) return { bin }
  }
  return {}
}

interface InspectedAgent { capability: WorkerAgentCapability; runner?: AgentRunner; catalog?: DeviceModelReader }

/**
 * 扫描当前 Mac / Linux 机器上项目目录之外的绝对 PATH，自动探测全部受支持 Agent 并构造执行器。
 * docs/design/42 §6：同时上报安装状态、登录态、可安装配方、密钥就绪状态与设备级缓存模型。
 */
export async function detectLocalAgents(
  projectDir: string,
  customSpecs: CustomAgentSpec[] = [],
  onlyHarness?: string,
  options: DetectAgentsOptions = {},
): Promise<{ capabilities: WorkerAgentCapability[]; runners: Map<string, AgentRunner>; catalogs: Map<string, DeviceModelReader> }> {
  const { signal } = options
  const cwd = await realpath(projectDir)
  const home = await realpath(homedir())
  const dirs = await resolveTrustedPathDirs(cwd, undefined, options.excludedDirs)
  const custom = new Map(customSpecs.map(spec => [spec.id, spec]))
  const accounts = options.personal ? await accountLaunchers(cwd, dirs, options.excludedDirs) : undefined
  const ids = [...new Set([...Object.keys(AGENT_SETUP), ...Object.keys(optionalDeviceAcp), ...custom.keys(), ...(accounts?.keys() ?? [])])]
  const includeMissing = options.includeMissing ?? (!onlyHarness || onlyHarness === 'auto')
  const inspect = async (id: string): Promise<InspectedAgent | undefined> => {
    const override = custom.get(id)
    const account = !override ? accounts?.get(id) : undefined
    const spec = Object.hasOwn(AGENT_SETUP, id) ? AGENT_SETUP[id] : undefined
    const optional = optionalAcp(id)
    const displayName = account ? `CCA ${account.name === 'max' ? 'Max' : account.name === 'pro' ? 'Pro' : account.name}`
      : override?.displayName ?? spec?.displayName ?? optional?.name ?? id
    const transport = override?.transport ?? spec?.transport ?? (optional ? 'acp' : 'cli')
    const found = account ? { bin: account.bin } : await resolveAgent(dirs, cwd, id, customSpecs, options.excludedDirs)
    const bin = found.bin
    if (account && !bin) return { capability: { harness: id, displayName, transport, available: false, state: 'error', reason: '未找到可用的 CCA 登录 Shell' } }
    if (!bin && optional && !override && onlyHarness !== id) return undefined
    const meta = override || !spec ? {} : await buildSetupMeta(id, dirs, bin)
    if (!bin) {
      return includeMissing || onlyHarness === id || override ? { capability: { harness: id, displayName, transport,
        available: false, state: 'missing', reason: `未在设备上找到 ${override?.command[0] ?? spec?.bin ?? id}`, ...meta } } : undefined
    }
    const env = deviceAgentEnv(override ? undefined : id, dirs.join(delimiter), home)
    const cmd = found.acpCommand ?? [bin, ...(account?.prefix ?? override?.command.slice(1) ?? [])]
    const probe = account || override || transport === 'acp' ? undefined : await probeAgentVersion(bin, env, signal)
    const version = probe?.version
    let auth: { state: AgentSetupState; reason?: string } = { state: 'auth_unknown' }
    if (probe && !probe.ok) auth = { state: 'error', reason: `${displayName} --version 启动失败` }
    else if (transport === 'acp') {
      auth = await probeAcpAgent(cmd, cwd, env, options)
      // 握手只验证协议。仅内置的 agy acp 支持独立登录查询，侧车和自定义命令不套用。
      if (auth.state === 'auth_unknown' && id === 'antigravity' && !override && !process.env.MESHONAL_WORKER_ANTIGRAVITY_CMD && cmd[1] === 'acp') {
        auth = await probeAgentAuth(id, bin, env, home, undefined, signal)
      }
    } else if (!override) auth = await probeAgentAuth(id, bin, env, home, account?.prefix, signal)
    const available = auth.state !== 'needs_login' && auth.state !== 'error'
    const models = available ? options.cachedModels?.get(id) : undefined
    const capability = { harness: id, displayName, transport, available, ...auth, ...(version ? { version } : {}),
      ...(models?.length ? { models } : {}), ...meta }
    if (!available) return { capability }
    const listable = account || transport === 'acp' || (!override && (deviceCatalogCommand(id) || ['codex', 'trae', 'claude-code'].includes(id)))
    return {
      capability,
      runner: transport === 'acp' ? acpRunner(cmd, env) : override
        ? genericCliRunner(cmd, env, displayName) : builtinRunner(account ? 'claude-code' : id, bin, env, account?.prefix),
      ...(listable ? { catalog: { identity: JSON.stringify([cmd, version, env.CLAUDE_ACCOUNTS_DIR, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR]),
        read: async (stop: AbortSignal) => (await listDeviceAgentModels(id, bin, cwd, env, { acpCommand: found.acpCommand, claudePrefix: account?.prefix, signal: stop })).models } } : {}),
    }
  }
  // 一起探测：总时间只看最慢的那个。最慢的往往是要整个启动起来才能握手的 ACP Agent
  const found = await Promise.all(ids.filter(id => !onlyHarness || onlyHarness === 'auto' || onlyHarness === id).map(inspect))
  // Hub 每次最多收 32 项；个人账号排在最后，多出来的不报，免得整次上报失效
  const rows = found.filter(row => row !== undefined).filter((row, index) => index < 32 || !accounts?.has(row.capability.harness))
  return {
    capabilities: rows.map(row => row.capability),
    runners: new Map(rows.flatMap(({ capability, runner }) => runner ? [[capability.harness, runner] as const] : [])),
    catalogs: new Map(rows.flatMap(({ capability, catalog }) => catalog ? [[capability.harness, catalog] as const] : [])),
  }
}
