import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectSecrets, createRedactor, localSecretValues, type HarnessAdapter, type ProjectStores } from '@meshonal/core'
import { AGENT_SETUP, RETIRED_HARNESSES, agentSearchPath, agentSecretName, describeInstall, managedAgentsDir, type AgentSetupSpec, type InstallRecipe } from '@meshonal/harness'
import { clearHarnessAvailability, harnessAvailability } from './harness-availability.js'

/**
 * Hub 这台机器上的 agent：装没装、登没登录、能怎么装（docs/design/42）。
 * 设置页不再只写"不可用"：没装的给安装按钮，装了没登录的给登录命令和填密钥的入口。
 */
export type AgentSetupState = 'ready' | 'auth_unknown' | 'missing' | 'needs_login' | 'installing' | 'error'

export interface AgentInstallJob {
  id: string
  harness: string
  command: string
  status: 'running' | 'succeeded' | 'failed'
  log: string[]
  startedAt: string
  endedAt?: string
  version?: string
  error?: string
}

export interface AgentSetupInfo {
  harness: string
  displayName: string
  state: AgentSetupState
  reason?: string
  install?: { kind: InstallRecipe['kind']; command: string }
  manual?: string
  keys: Array<{ env: string; label: string; present: boolean }>
  login?: { command: string; hint: string }
  job?: AgentInstallJob
}

export interface AgentSetupView {
  machine: { id: 'hub'; name: string; platform: NodeJS.Platform }
  agentsDir: string
  agents: AgentSetupInfo[]
}

const LOG_LINES = 300
const INSTALL_TIMEOUT_MS = 10 * 60_000
const SCRIPT_BYTES = 2 * 1024 * 1024
const jobs = new Map<string, AgentInstallJob>()
const latest = new Map<string, AgentInstallJob>()

/** 内置 id 直接对表；自加的 ACP 条目按 preset 对（例如 Antigravity）。 */
export function setupSpecOf(stores: ProjectStores, harness: string): { key: string; spec: AgentSetupSpec } | undefined {
  if (Object.hasOwn(AGENT_SETUP, harness)) return { key: harness, spec: AGENT_SETUP[harness]! }
  const preset = stores.config.harnesses?.find(item => item.id === harness && item.kind === 'acp')
  const key = preset?.kind === 'acp' ? preset.preset : undefined
  return key && Object.hasOwn(AGENT_SETUP, key) ? { key, spec: AGENT_SETUP[key]! } : undefined
}

const missingBinary = (reason: string | undefined) => !!reason && /ENOENT|not found|未找到|找不到|未安装|no such file/i.test(reason)

function onPath(bin: string): Promise<boolean> {
  return new Promise(resolve => execFile('/bin/sh', ['-c', 'command -v "$1"', 'sh', bin], { env: { ...process.env, PATH: agentSearchPath() }, timeout: 5_000 }, error => resolve(!error)))
}

/** 这台机器能用的第一个配方：npm / uv 要先有这个命令，厂商脚本只要有 shell。 */
async function loginCommand(login: NonNullable<AgentSetupSpec['login']>): Promise<string> {
  const [bin, ...args] = login.argv
  const located = await new Promise<string>(resolve => execFile('/bin/sh', ['-c', 'command -v "$1"', 'sh', bin!], { env: { PATH: agentSearchPath() }, timeout: 5000 }, (error, stdout) => resolve(error ? bin! : stdout.trim())))
  const quote = (s: string) => /^[a-zA-Z0-9_./=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`
  return [...Object.entries(login.env ?? {}).map(([k, v]) => `${k}=${quote(v)}`), ...[located, ...args].map(quote)].join(' ')
}

async function usableRecipe(spec: AgentSetupSpec): Promise<InstallRecipe | undefined> {
  for (const recipe of spec.install) {
    if (recipe.kind === 'script' || await onPath(recipe.kind)) return recipe
  }
  return undefined
}

export async function listAgentSetup(stores: ProjectStores, adapters: Record<string, HarnessAdapter>): Promise<AgentSetupView> {
  let local: Record<string, string> = {}
  try { local = localSecretValues() } catch { /* 密钥库读不了就当都没填，状态里照样能看到缺什么 */ }
  const agents = await Promise.all(Object.values(adapters).filter(adapter => !RETIRED_HARNESSES.has(adapter.id)).map(async (adapter): Promise<AgentSetupInfo | undefined> => {
    const found = setupSpecOf(stores, adapter.id)
    if (!found) return undefined
    const { key, spec } = found
    const job = latest.get(key)
    const availability = await harnessAvailability(stores.config, stores.projectDir, adapter)
    const missing = !availability.ok && missingBinary(availability.reason)
    const state: AgentSetupState = job?.status === 'running' ? 'installing'
      : availability.ok ? availability.ownReady === true ? 'ready' : availability.ownReady === false ? 'needs_login' : 'auth_unknown'
      : missing ? 'missing' : 'error'
    const recipe = state === 'missing' || state === 'installing' ? await usableRecipe(spec) : undefined
    const login = spec.login ? await loginCommand(spec.login) : undefined
    return {
      harness: adapter.id, displayName: adapter.displayName, state,
      ...(availability.ok ? availability.ownReady === false && availability.ownReason ? { reason: availability.ownReason } : {} : { reason: availability.reason }),
      ...(recipe ? { install: { kind: recipe.kind, command: describeInstall(recipe) } } : {}),
      ...(!recipe && (state === 'missing' || state === 'installing') ? { manual: spec.manual ?? `这台电脑上缺少安装 ${adapter.displayName} 需要的工具（${spec.install.map(item => item.kind).join(' / ')}）` } : {}),
      keys: (spec.keys ?? []).map(item => ({ env: item.env, label: item.label, present: Boolean(local[agentSecretName(key, item.env)]?.trim()) })),
      ...(login && spec.login ? { login: { command: login, hint: spec.login.hint } } : {}),
      ...(job ? { job } : {}),
    }
  }))
  return { machine: { id: 'hub', name: hostname(), platform: platform() }, agentsDir: managedAgentsDir(), agents: agents.filter((item): item is AgentSetupInfo => !!item) }
}

export function agentInstallJob(id: string): AgentInstallJob | undefined {
  return jobs.get(id)
}

/** 后台装：同一个 agent 同时只装一份；装完用 --version 验一遍，再让可用性重新探测。 */
export async function startAgentInstall(stores: ProjectStores, harness: string): Promise<AgentInstallJob> {
  const found = setupSpecOf(stores, harness)
  if (!found) throw new Error(`${harness} 没有安装配方`)
  const running = latest.get(found.key)
  if (running?.status === 'running') return running
  const recipe = await usableRecipe(found.spec)
  if (!recipe) throw new Error(found.spec.manual ?? `这台电脑上缺少安装 ${harness} 需要的工具`)
  // 配方检查包含异步 PATH 探测；登记前重查，之后到登记之间不能再 await。
  const concurrent = latest.get(found.key)
  if (concurrent?.status === 'running') return concurrent
  const job: AgentInstallJob = { id: randomUUID(), harness, command: describeInstall(recipe), status: 'running', log: [], startedAt: new Date().toISOString() }
  jobs.set(job.id, job)
  latest.set(found.key, job)
  void runInstall(job, recipe, found.spec).finally(() => {
    job.endedAt = new Date().toISOString()
    clearHarnessAvailability(stores.projectDir)
  })
  return job
}

async function runInstall(job: AgentInstallJob, recipe: InstallRecipe, spec: AgentSetupSpec): Promise<void> {
  const redact = createRedactor(collectSecrets())
  const append = (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) if (line.trim()) job.log.push(redact(line).slice(0, 500))
    if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES)
  }
  let scriptDir: string | undefined
  try {
    let command: string, args: string[]
    if (recipe.kind === 'npm') [command, args] = ['npm', ['install', '-g', '--prefix', managedAgentsDir(), recipe.package]]
    else if (recipe.kind === 'uv') [command, args] = ['uv', ['tool', 'install', recipe.package]]
    else {
      // 先把厂商脚本下到本地再跑，不在 shell 里 curl | sh：下载失败、被截断时不会执行半截脚本
      append(`下载 ${recipe.url}`)
      const response = await fetch(recipe.url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
      if (!response.ok) throw new Error(`下载安装脚本失败：HTTP ${response.status}`)
      const script = await response.text()
      if (script.length > SCRIPT_BYTES) throw new Error('安装脚本超过 2 MiB，已放弃执行')
      scriptDir = await mkdtemp(join(tmpdir(), 'meshonal-agent-install-'))
      const file = join(scriptDir, 'install.sh')
      await writeFile(file, script, { mode: 0o700 })
      await chmod(file, 0o700)
      ;[command, args] = [recipe.shell, [file]]
    }
    append(`$ ${job.command}`)
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(command, args, { env: { ...process.env, PATH: agentSearchPath() }, stdio: ['ignore', 'pipe', 'pipe'] })
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('安装超过 10 分钟，已停止')) }, INSTALL_TIMEOUT_MS)
      child.stdout.on('data', data => append(String(data)))
      child.stderr.on('data', data => append(String(data)))
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.on('close', exit => { clearTimeout(timer); resolve(exit ?? 1) })
    })
    if (code !== 0) throw new Error(`安装命令退出码 ${code}`)
    job.version = await new Promise<string>((resolve, reject) => execFile(spec.bin, ['--version'], { env: { ...process.env, PATH: agentSearchPath() }, timeout: 20_000 },
      (error, stdout) => error ? reject(new Error(`装完了但运行 ${spec.bin} --version 失败：${error.message}`)) : resolve(String(stdout).trim().split('\n')[0]!.slice(0, 120))))
    append(`已安装：${job.version}`)
    job.status = 'succeeded'
  } catch (error) {
    job.status = 'failed'
    job.error = redact(error instanceof Error ? error.message : String(error))
    append(job.error)
  } finally {
    if (scriptDir) await rm(scriptDir, { recursive: true, force: true })
  }
}
