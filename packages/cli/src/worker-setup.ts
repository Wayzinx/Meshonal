import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import {
  AGENT_SETUP,
  agentSecretName,
  describeInstall,
  managedAgentsDir,
  type AgentSetupSpec,
  type AgentSetupState,
  type DeviceAgentKeyStatus,
  type DeviceSetupDirective,
  type DeviceSetupStatus,
  type InstallRecipe,
} from '@meshonal/core/agent-setup'
import { deviceCatalogCommand, listCodexFamilyModels, parseDeviceModels } from '@meshonal/harness'
export { resolveTrustedPathDirs } from './worker-path.js'
import { listAcpModels } from './worker-acp.js'
import { claudeLauncherModels, codexAppServerModels } from './worker-model-probe.js'

/**
 * 远端设备端（Link / Worker）Agent 安装、密钥库、设备码登录与模型发现（docs/design/42 §6）。
 * 复用内置模型解析器；下载版将其内联，不要求设备安装 npm 包。
 */
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/
const INSTALL_TIMEOUT_MS = 10 * 60_000
const LOGIN_TIMEOUT_MS = 3 * 60_000
const SCRIPT_BYTES = 2 * 1024 * 1024
const MAX_LOG_LINES = 200
type VersionProbe = { ok: boolean; version?: string }
const VERSION_CACHE = new Map<string, { stamp: string; result: VersionProbe }>()

export interface DeviceSetupProgress {
  id: string
  status: DeviceSetupStatus
  command?: string
  log?: string[]
  version?: string
  models?: string[]
  authUrl?: string
  deviceCode?: string
  error?: string
}

export function deviceSecretsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.MESHONAL_SECRETS_FILE || join(homedir(), '.config', 'meshonal', 'secrets.json')
}

export function readDeviceSecrets(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  let fd: number
  try { fd = openSync(deviceSecretsPath(env), constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    return {}
  }
  try {
    if (!fstatSync(fd).isFile()) return {}
    const parsed: unknown = JSON.parse(readFileSync(fd, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (SECRET_NAME.test(k) && typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  } finally {
    closeSync(fd)
  }
}

async function assertNoSymlinkPath(dir: string, file: string): Promise<void> {
  const checks = [dir, file]
  for (const target of checks) {
    try {
      const info = await lstat(target)
      if (info.isSymbolicLink()) throw new Error(`拒绝写入符号链接路径：${target}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/** 写入或删除设备本机密钥（0600，防符号链接，原子替换）。 */
export async function writeDeviceSecret(name: string, value: string | null, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!SECRET_NAME.test(name)) throw new Error('密钥名不合法')
  if (value !== null && !value.trim()) throw new Error('密钥值不能为空')
  const file = deviceSecretsPath(env)
  const dir = dirname(file)
  await assertNoSymlinkPath(dir, file)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const values = readDeviceSecrets(env)
  if (value === null) delete values[name]
  else values[name] = value
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(values))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
}

/** 只把设备密钥库里属于该 agent 的密钥按其原生变量名导出，严格隔离不同 agent。 */
export function deviceAgentSecretEnv(harness: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const spec = AGENT_SETUP[harness]
  if (!spec?.keys?.length) return {}
  const local = readDeviceSecrets(env)
  const out: Record<string, string> = {}
  for (const key of spec.keys) {
    const val = local[agentSecretName(harness, key.env)]
    if (val?.trim()) out[key.env] = val
  }
  return out
}

/** 返回某个 agent 在本设备上的密钥就绪状态（绝不返回明文）。 */
export function deviceAgentKeyStatuses(harness: string, env: NodeJS.ProcessEnv = process.env): DeviceAgentKeyStatus[] {
  const spec = AGENT_SETUP[harness]
  if (!spec?.keys?.length) return []
  const local = readDeviceSecrets(env)
  return spec.keys.map((key) => ({
    env: key.env,
    label: key.label,
    present: Boolean(local[agentSecretName(harness, key.env)]?.trim() || env[key.env]?.trim()),
  }))
}

// 只复用该工具自身的设备环境，不把整个 Link 进程（包括 Hub token）传给子进程。
const configVars: Record<string, string[]> = {
  'claude-code': ['MESHONAL_CLAUDE_SETTING_SOURCES', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['CODEX_HOME'], trae: ['TRAE_HOME', 'TRAE_CLI_HOME'], pi: ['PI_CODING_AGENT_DIR'],
  'gemini-cli': ['GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT'], dsh: ['DSH_HOME'],
  'qwen-code': ['QWEN_HOME'], 'kimi-cli': ['KIMI_SHARE_DIR'], opencode: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR'],
}

export function deviceAgentEnv(id: string | undefined, path: string, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: path, HOME: home, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, USER: process.env.USER, SHELL: process.env.SHELL }
  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', ...(id && Object.hasOwn(configVars, id) ? configVars[id]! : []), ...(id ? AGENT_SETUP[id]?.keys ?? [] : []).map(k => k.env)]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (id?.startsWith('claude-code.')) {
    if (process.env.CLAUDE_ACCOUNTS_DIR) env.CLAUDE_ACCOUNTS_DIR = process.env.CLAUDE_ACCOUNTS_DIR
    if (process.env.MESHONAL_CLAUDE_SETTING_SOURCES) env.MESHONAL_CLAUDE_SETTING_SOURCES = process.env.MESHONAL_CLAUDE_SETTING_SOURCES
  }
  if (id === 'codex' && process.env.MESHONAL_WORKER_CODEX_HOME) env.CODEX_HOME = process.env.MESHONAL_WORKER_CODEX_HOME
  return id ? Object.assign(env, deviceAgentSecretEnv(id)) : env
}

function redactLines(text: string, secrets: string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length >= 6) out = out.replaceAll(secret, '[REDACTED]')
  }
  return out
}

function runQuick(bin: string, args: string[], env: NodeJS.ProcessEnv,
  { timeoutMs = 4_000, maxBuffer = 256 * 1024, cwd, signal }: { timeoutMs?: number; maxBuffer?: number; cwd?: string; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolveRun) => {
    execFile(bin, args, { env, cwd, timeout: timeoutMs, maxBuffer, signal }, (error, stdout, stderr) => {
      const code = error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0
      resolveRun({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code })
    }).stdin?.end()
  })
}

export async function probeAgentVersion(bin: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<VersionProbe> {
  const info = await stat(bin).catch(() => undefined)
  const stamp = info ? `${info.size}:${Math.floor(info.mtimeMs)}` : ''
  const cached = VERSION_CACHE.get(bin)
  if (cached && cached.stamp === stamp) return cached.result
  const res = await runQuick(bin, ['--version'], env, { timeoutMs: 3_000, signal })
  const first = (res.stdout || res.stderr).trim().split(/\r?\n/)[0]?.trim()
  const version = res.ok && first && first.length <= 80 && !first.startsWith('{') ? first.slice(0, 64) : undefined
  const result = { ok: res.ok, version }
  if (res.ok) VERSION_CACHE.set(bin, { stamp, result })
  return result
}

/**
 * 探测设备端已安装 agent 的登录态（借鉴 persona 与 docs/design/42 §2）：
 * 仅在明确确认未登录时标 needs_login，无法确认时标 auth_unknown（避免误伤模拟脚本与自定义包装）。
 */
export async function probeAgentAuth(harness: string, bin: string, env: NodeJS.ProcessEnv, home: string, prefix: string[] = [], signal?: AbortSignal): Promise<{ state: AgentSetupState; reason?: string }> {
  if (harness === 'antigravity') {
    const res = await runQuick(bin, ['login', '--status'], env, { timeoutMs: 6_000, cwd: home, signal })
    const status = `${res.stdout}\n${res.stderr}`
    if (/unknown (flag|option|command)|unrecognized|usage:\s*agy/i.test(status)) return { state: 'auth_unknown' }
    if (/\b(?:not (?:signed in|logged in|authenticated)|unauthenticated|signed out|logged out|login required)\b/i.test(status)) {
      return { state: 'needs_login', reason: '请在设备终端运行 agy login' }
    }
    return { state: res.ok && /\b(?:signed in|logged in|authenticated)\b/i.test(status) ? 'ready' : 'auth_unknown' }
  }
  if (harness === 'claude-code' || prefix.length) {
    if (!prefix.length && (env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim())) return { state: 'ready' }
    const res = await runQuick(bin, [...prefix, 'auth', 'status', '--json'], env, { timeoutMs: prefix.length ? 10_000 : 4_000, cwd: home, signal })
    const raw = res.stdout.slice(res.stdout.indexOf('{'), res.stdout.lastIndexOf('}') + 1)
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        if (res.ok && (parsed.loggedIn === true || parsed.authenticated === true)) return { state: 'ready' }
        if (parsed.loggedIn === false || parsed.authenticated === false) return { state: 'needs_login', reason: 'Claude Code 尚未登录' }
      } catch { /* 非 JSON 状态输出，按未知处理 */ }
    }
    if (!res.ok && /not logged in|login required|unauthenticated/i.test(`${res.stdout}\n${res.stderr}`)) {
      return { state: 'needs_login', reason: 'Claude Code 尚未登录' }
    }
    if (prefix.length && !res.ok) return { state: 'error', reason: res.code === 127 ? '设备的交互式 Shell 未找到 cca' : 'CCA 账号启动失败，请在设备上检查该账号' }
    return { state: 'auth_unknown' }
  }
  if (harness === 'codex') {
    if (env.OPENAI_API_KEY?.trim()) return { state: 'ready' }
    const res = await runQuick(bin, ['login', 'status'], env, { signal })
    const combined = `${res.stdout}\n${res.stderr}`
    if (/not logged in|not authenticated|unauthenticated|login required|no credentials|api key (?:is )?not configured/i.test(combined)) return { state: 'needs_login', reason: 'Codex 尚未登录' }
    // 新版 CLI 只确认本机配置了密钥，实际鉴权仍取决于所选服务。
    if (res.ok && /\blogged in\b|\bauthenticated\b|^\s*API key configured\b/im.test(combined)) return { state: 'ready' }
    return { state: 'auth_unknown' }
  }
  if (harness === 'dsh') {
    if (env.DEEPSEEK_API_KEY?.trim()) return { state: 'ready' }
    return { state: 'auth_unknown' }
  }
  if (harness === 'gemini-cli') {
    if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) return { state: 'ready' }
    if (existsSync(join(home, '.gemini', 'oauth_creds.json')) || existsSync(join(home, '.gemini', 'google_accounts.json'))) return { state: 'ready' }
    return { state: 'auth_unknown' }
  }
  if (harness === 'cursor-agent') {
    if (env.CURSOR_API_KEY?.trim()) return { state: 'ready' }
    return { state: 'auth_unknown' }
  }
  return { state: 'auth_unknown' }
}

async function commandOnDirs(dirs: string[], bin: string): Promise<boolean> {
  if (isAbsolute(bin)) return access(bin, constants.X_OK).then(() => true, () => false)
  for (const dir of dirs) {
    const target = join(dir, bin)
    if (await access(target, constants.X_OK).then(() => true, () => false)) return true
  }
  return false
}

export async function usableDeviceRecipe(spec: AgentSetupSpec, dirs: string[]): Promise<InstallRecipe | undefined> {
  for (const recipe of spec.install) {
    if (recipe.kind === 'script') return recipe
    if (await commandOnDirs(dirs, recipe.kind)) return recipe
  }
  return undefined
}

/** 按设备端 agent 实时列可用模型（docs/design/42 §5 & §6.6）。 */
export async function listDeviceAgentModels(
  harness: string,
  bin: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  { acpCommand, claudePrefix, signal }: { acpCommand?: string[]; claudePrefix?: string[]; signal?: AbortSignal } = {},
): Promise<{ models: string[]; log: string[] }> {
  const log: string[] = []
  const catalog = deviceCatalogCommand(harness)
  if (acpCommand || harness === 'antigravity' || catalog?.acp) {
    const cmd = acpCommand ?? [bin, ...catalog?.args ?? ['acp']]
    const probeDir = await mkdtemp(join(tmpdir(), 'meshonal-link-models-'))
    const models = await listAcpModels(cmd, probeDir, env, signal).finally(() => rm(probeDir, { recursive: true, force: true }))
    return { models, log: [models.length ? `ACP 返回 ${models.length} 个模型` : 'ACP 会话未报告可选模型，可用设备默认模型'] }
  }
  const list = async (args: string[]) => {
    const res = await runQuick(bin, args, env, { timeoutMs: 20_000, maxBuffer: 32 * 1024 * 1024, cwd, signal })
    if (!res.ok) throw new Error(`${harness} ${args.join(' ')} 执行失败，请检查设备上的 CLI 版本和登录状态`)
    return res.stdout
  }
  if (harness === 'codex' || harness === 'trae' || catalog) {
    const rows = harness === 'codex' ? await listCodexFamilyModels(harness, list).catch(() => [])
      : harness === 'trae' ? await listCodexFamilyModels(harness, list) : parseDeviceModels(harness, await list(catalog!.args))
    const models = harness === 'codex' && !rows.length ? await codexAppServerModels(bin, env, signal)
      : [...new Set(rows.map(m => m.id).filter(id => id.length <= 128))].slice(0, 64)
    return { models, log: [`设备返回 ${models.length} 个可见模型`] }
  }
  if (claudePrefix) {
    const models = await claudeLauncherModels(bin, claudePrefix, env, signal)
    return { models, log: [`当前 CCA 账号返回 ${models.length} 个可选模型`] }
  }
  if (harness === 'claude-code') {
    log.push('Claude Code 支持自带别名：opus / sonnet / haiku')
    return { models: ['opus', 'sonnet', 'haiku'], log }
  }
  log.push(`${harness} 暂无独立的远程列模型命令，运行任务时可使用默认模型或自定义模型名`)
  return { models: [], log }
}

function extractAuthArtifacts(text: string): { authUrl?: string; deviceCode?: string } {
  const out: { authUrl?: string; deviceCode?: string } = {}
  const explicit = /MESHONAL_AUTH_URL=(https:\/\/[^\s"'<>]+)/.exec(text)
  const generic = /(https:\/\/[^\s"'<>]+)/.exec(text)
  const rawUrl = explicit?.[1] ?? generic?.[1]
  if (rawUrl) out.authUrl = rawUrl.replace(/[),.;]+$/, '')
  const labeled = /(?:code|设备码|验证码|one-time code)[^A-Za-z0-9\n]{0,12}([A-Z0-9]{4,6}-[A-Z0-9]{4,6}|[A-Z0-9]{6,12})/i.exec(text)
  const dashed = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(text)
  const rawCode = labeled?.[1] ?? dashed?.[1]
  if (rawCode && !/^\d{4}-\d{2}$/.test(rawCode)) out.deviceCode = rawCode.toUpperCase()
  return out
}

export function parseSetupDirective(value: unknown): DeviceSetupDirective | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const rec = value as Record<string, unknown>
  const kinds = new Set(['install', 'set-key', 'delete-key', 'login', 'probe', 'list-models'])
  if (typeof rec.id !== 'string' || !rec.id || typeof rec.agent !== 'string' || !rec.agent || !kinds.has(String(rec.kind))) return undefined
  return {
    id: rec.id,
    kind: rec.kind as DeviceSetupDirective['kind'],
    agent: rec.agent,
    ...(typeof rec.env === 'string' ? { env: rec.env } : {}),
    ...(typeof rec.value === 'string' ? { value: rec.value } : {}),
  }
}

export async function executeDeviceSetupDirective(options: {
  directive: DeviceSetupDirective
  cwd: string
  home: string
  trustedDirs: string[]
  locateAgentBin: (harness: string) => Promise<{ bin?: string; acpCommand?: string[]; claudePrefix?: string[]; customTransport?: 'acp' | 'cli' }>
  onModelsDiscovered: (harness: string, models: string[]) => void
  onRefreshAgents: () => Promise<unknown[]>
  onReport: (progress: DeviceSetupProgress, agents?: unknown[]) => Promise<void>
  signal: AbortSignal
}): Promise<void> {
  const { directive, cwd, home, trustedDirs, locateAgentBin, onModelsDiscovered, onRefreshAgents, onReport, signal } = options
  const log: string[] = []
  const secrets = Object.values(readDeviceSecrets()).concat(directive.value ? [directive.value] : [])
  const trustedPath = trustedDirs.join(delimiter)
  const baseEnv = deviceAgentEnv(undefined, trustedPath, home)
  const pushLog = (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      const clean = redactLines(line.trim(), secrets)
      if (clean) log.push(clean.slice(0, 500))
    }
    if (log.length > MAX_LOG_LINES) log.splice(0, log.length - MAX_LOG_LINES)
  }

  try {
    if (directive.kind === 'probe') {
      pushLog('正在重新探测本机全部 Agent 状态…')
      await onReport({ id: directive.id, status: 'running', log: [...log] })
      const agents = await onRefreshAgents()
      pushLog(`探测完成（共 ${agents.length} 项）`)
      await onReport({ id: directive.id, status: 'succeeded', log: [...log] }, agents)
      return
    }

    if (directive.kind === 'set-key' || directive.kind === 'delete-key') {
      const spec = AGENT_SETUP[directive.agent]
      if (!spec?.keys?.some((k) => k.env === directive.env)) {
        throw new Error(`${directive.agent} 不接受密钥 ${directive.env ?? ''}`)
      }
      const secretKey = agentSecretName(directive.agent, directive.env!)
      if (directive.kind === 'set-key') {
        if (!directive.value?.trim()) throw new Error('密钥值不能为空')
        await writeDeviceSecret(secretKey, directive.value.trim())
        pushLog(`已写入本机密钥库（0600）：${directive.env}`)
      } else {
        await writeDeviceSecret(secretKey, null)
        pushLog(`已从本机密钥库移除：${directive.env}`)
      }
      const agents = await onRefreshAgents()
      await onReport({ id: directive.id, status: 'succeeded', log: [...log] }, agents)
      return
    }

    if (directive.kind === 'list-models') {
      const found = await locateAgentBin(directive.agent)
      if (!found.bin && !found.acpCommand) throw new Error(`本机未找到 ${directive.agent} 可执行文件`)
      if (found.customTransport === 'cli') throw new Error('此自定义 CLI 未声明模型清单接口，可使用设备默认模型')
      const env = deviceAgentEnv(found.customTransport ? undefined : directive.agent, trustedPath, home)
      pushLog(`正在查询 ${directive.agent} 可用模型…`)
      await onReport({ id: directive.id, status: 'running', log: [...log] })
      const { models, log: lines } = await listDeviceAgentModels(directive.agent, found.bin ?? found.acpCommand![0]!, cwd, env, { ...found, signal })
      for (const line of lines) pushLog(line)
      onModelsDiscovered(directive.agent, models)
      const agents = await onRefreshAgents()
      await onReport({ id: directive.id, status: 'succeeded', models, log: [...log] }, agents)
      return
    }

    if (directive.kind === 'install') {
      const spec = AGENT_SETUP[directive.agent]
      if (!spec) throw new Error(`${directive.agent} 没有内置安装配方`)
      const recipe = await usableDeviceRecipe(spec, trustedDirs)
      if (!recipe) throw new Error(spec.manual ?? `这台设备上缺少安装 ${spec.displayName} 所需的工具`)
      const command = describeInstall(recipe)
      pushLog(`准备在本机安装 ${spec.displayName}`)
      await onReport({ id: directive.id, status: 'running', command, log: [...log] })

      let scriptDir: string | undefined
      let lastReport = Date.now()
      const flushProgress = () => {
        if (Date.now() - lastReport < 800) return
        lastReport = Date.now()
        void onReport({ id: directive.id, status: 'running', command, log: [...log] }).catch(() => {})
      }

      try {
        let bin: string
        let args: string[]
        if (recipe.kind === 'npm') [bin, args] = ['npm', ['install', '-g', '--prefix', managedAgentsDir(), recipe.package]]
        else if (recipe.kind === 'uv') [bin, args] = ['uv', ['tool', 'install', recipe.package]]
        else {
          pushLog(`下载 ${recipe.url}`)
          const res = await fetch(recipe.url, { redirect: 'follow', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) })
          if (!res.ok) throw new Error(`下载安装脚本失败：HTTP ${res.status}`)
          const text = await res.text()
          if (Buffer.byteLength(text) > SCRIPT_BYTES) throw new Error('安装脚本超过 2 MiB，已放弃执行')
          scriptDir = await mkdtemp(join(tmpdir(), 'meshonal-link-install-'))
          const file = join(scriptDir, 'install.sh')
          await writeFile(file, text, { mode: 0o700 })
          await chmod(file, 0o700)
          ;[bin, args] = [recipe.shell, [file]]
        }
        pushLog(`$ ${command}`)
        await onReport({ id: directive.id, status: 'running', command, log: [...log] })
        const code = await new Promise<number>((resolveCode, rejectCode) => {
          const child = spawn(bin, args, { env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] })
          const timer = setTimeout(() => { child.kill('SIGTERM'); rejectCode(new Error('安装超过 10 分钟，已停止')) }, INSTALL_TIMEOUT_MS)
          const onAbort = () => { child.kill('SIGTERM'); rejectCode(new Error('Worker 停止，安装中断')) }
          signal.addEventListener('abort', onAbort, { once: true })
          child.stdout.on('data', (d) => { pushLog(String(d)); flushProgress() })
          child.stderr.on('data', (d) => { pushLog(String(d)); flushProgress() })
          child.on('error', (err) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); rejectCode(err) })
          child.on('close', (exit) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolveCode(exit ?? 1) })
        })
        if (code !== 0) throw new Error(`安装命令退出码 ${code}`)
      } finally {
        if (scriptDir) await rm(scriptDir, { recursive: true, force: true })
      }

      const installed = (await locateAgentBin(directive.agent)).bin ?? (recipe.kind === 'npm' ? join(managedAgentsDir(), 'bin', spec.bin) : spec.bin)
      const verified = await runQuick(installed, ['--version'], baseEnv, { timeoutMs: 15_000, signal })
      const version = verified.ok ? (verified.stdout || verified.stderr).trim().split(/\r?\n/)[0]?.slice(0, 64) : undefined
      if (version) pushLog(`已安装：${version}`)
      else pushLog(`安装完成，正在刷新本机探测…`)
      const agents = await onRefreshAgents()
      await onReport({ id: directive.id, status: 'succeeded', command, version, log: [...log] }, agents)
      return
    }

    if (directive.kind === 'login') {
      const spec = AGENT_SETUP[directive.agent]
      if (!spec?.login) throw new Error(`${directive.agent} 不支持设备端登录流程`)
      const found = await locateAgentBin(directive.agent)
      if (!found.bin) throw new Error(`本机未找到 ${directive.agent} 可执行文件`)
      const bin = found.bin
      const args = spec.login.argv.slice(1)
      let helperDir: string | undefined
      const loginEnv: NodeJS.ProcessEnv = { ...deviceAgentEnv(directive.agent, trustedPath, home), ...(spec.login.env ?? {}) }

      // Claude Code 等会尝试唤起 BROWSER：用临时零依赖脚本截获 OAuth 链接并回传网页（docs/design/42 §6.5）
      if (directive.agent === 'claude-code') {
        helperDir = await mkdtemp(join(tmpdir(), 'meshonal-link-auth-'))
        const helper = join(helperDir, 'capture-url.sh')
        await writeFile(helper, '#!/bin/sh\nprintf \'MESHONAL_AUTH_URL=%s\\n\' "$1"\n', { mode: 0o700 })
        await chmod(helper, 0o700)
        loginEnv.BROWSER = helper
      }

      const command = [bin, ...args].join(' ')
      pushLog(`$ ${command}`)
      await onReport({ id: directive.id, status: 'running', command, log: [...log] })

      let authUrl: string | undefined
      let deviceCode: string | undefined
      let lastReport = Date.now()
      const handleOutput = (chunk: string) => {
        pushLog(chunk)
        const extracted = extractAuthArtifacts(chunk)
        let changed = false
        if (extracted.authUrl && extracted.authUrl !== authUrl) { authUrl = extracted.authUrl; changed = true }
        if (extracted.deviceCode && extracted.deviceCode !== deviceCode) { deviceCode = extracted.deviceCode; changed = true }
        if (changed || Date.now() - lastReport >= 1000) {
          lastReport = Date.now()
          const status: DeviceSetupStatus = authUrl || deviceCode ? 'waiting_auth' : 'running'
          void onReport({ id: directive.id, status, command, authUrl, deviceCode, log: [...log] }).catch(() => {})
        }
      }

      try {
        const code = await new Promise<number>((resolveCode, rejectCode) => {
          const child = spawn(bin, args, { env: loginEnv, stdio: ['ignore', 'pipe', 'pipe'] })
          const timer = setTimeout(() => { child.kill('SIGTERM'); rejectCode(new Error('登录等待超过 3 分钟已超时，若已完成授权请点击「重新检测」')) }, LOGIN_TIMEOUT_MS)
          const onAbort = () => { child.kill('SIGTERM'); rejectCode(new Error('Worker 停止，登录中断')) }
          signal.addEventListener('abort', onAbort, { once: true })
          child.stdout.on('data', (d) => handleOutput(String(d)))
          child.stderr.on('data', (d) => handleOutput(String(d)))
          child.on('error', (err) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); rejectCode(err) })
          child.on('close', (exit) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolveCode(exit ?? 1) })
        })
        if (code !== 0) throw new Error(`登录进程退出码 ${code}`)
      } finally {
        if (helperDir) await rm(helperDir, { recursive: true, force: true })
      }

      pushLog('登录完成，正在重新验证状态…')
      const agents = await onRefreshAgents()
      await onReport({ id: directive.id, status: 'succeeded', command, authUrl, deviceCode, log: [...log] }, agents)
      return
    }
  } catch (error) {
    const message = redactLines(error instanceof Error ? error.message : String(error), secrets)
    pushLog(message)
    const agents = await onRefreshAgents().catch(() => undefined)
    await onReport({ id: directive.id, status: 'failed', error: message, log: [...log] }, agents).catch(() => {})
  }
}
