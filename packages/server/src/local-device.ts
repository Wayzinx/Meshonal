import { spawn, type ChildProcess } from 'node:child_process'
import { access, realpath, stat } from 'node:fs/promises'
import { expandHome } from './local-folders.js'
import type { Enrolled, TeamAdmissions } from './team-admissions.js'

export type LocalDeviceState = 'starting' | 'connected' | 'reconnecting' | 'error' | 'stopped'

export interface LocalDeviceStatus {
  state: LocalDeviceState
  lastError?: string
  startedAt?: string
}

export interface LocalWorkerLaunchOptions {
  hub: string
  space: string
  node: string
  harness: string
  project: string
  token: string
  dirs?: string[]
  getLocalDirs?: () => readonly string[]
  workspaceRoots?: string[]
  concurrency?: number
}

export type LocalWorkerRunner = (options: LocalWorkerLaunchOptions, signal: AbortSignal) => Promise<void>

export interface LocalDeviceManagerOptions {
  runner?: LocalWorkerRunner
  scriptPath?: string
  backoffBaseMs?: number
}

interface ManagedLocal {
  scope: string
  nodeId: string
  status: LocalDeviceStatus
  generation?: string
  pickedDirs: readonly string[]
  controller?: AbortController
  child?: ChildProcess
  running?: Promise<void>
  retryTimer?: ReturnType<typeof setTimeout>
  attempts: number
  stopped: boolean
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(info => info.isDirectory(), () => false)
}

/**
 * Hub 宿主机本机直连管理器：
 * 在 Hub 所在的同一台电脑上直接运行账号设备的 Worker，无需下载 meshonal-link.mjs 或手动配对码；
 * Hub 重启自动拉起、异常退出指数退避恢复、关闭时统一收尾。
 */
export class LocalDeviceManager {
  private readonly workers = new Map<string, ManagedLocal>()
  private hubPort: number | undefined
  private closed = false
  private readonly runner?: LocalWorkerRunner
  private readonly scriptPath?: string
  private readonly backoffBaseMs: number

  constructor(private readonly admissions: TeamAdmissions, options: LocalDeviceManagerOptions = {}) {
    this.runner = options.runner
    this.scriptPath = options.scriptPath
    this.backoffBaseMs = options.backoffBaseMs ?? 3000
  }

  private key(scope: string, nodeId: string): string {
    return `${scope}\0${nodeId}`
  }

  setHubPort(port: number): void {
    this.hubPort = port
  }

  async supported(): Promise<boolean> {
    if (this.runner) return true
    if (!this.scriptPath) return false
    return access(this.scriptPath).then(() => true, () => false)
  }

  status(scope: string, nodeId: string): LocalDeviceStatus | undefined {
    const entry = this.workers.get(this.key(scope, nodeId))
    return entry ? { ...entry.status } : undefined
  }

  get supportsDirectoryPicker(): boolean {
    return !!this.runner
  }

  refreshDirectories(scope: string, record: Enrolled) {
    const entry = this.workers.get(this.key(scope, record.nodeId))
    const dirs = record.pickedDirs ?? []
    // 同一代只会追加目录，异步写回不能覆盖较新的授权或已重连的 Worker。
    if (entry?.generation === record.generation && dirs.length >= entry.pickedDirs.length) entry.pickedDirs = dirs
  }

  async startScope(scope: string): Promise<void> {
    if (this.closed || !this.hubPort || !await this.supported()) return
    const entries = await this.admissions.listLocalEntries(scope).catch(() => [])
    for (const entry of entries) {
      if (this.workers.has(this.key(scope, entry.nodeId))) continue
      void this.reconnect(scope, entry.nodeId).catch(() => {})
    }
  }

  async connect(scope: string, record: Enrolled, token: string): Promise<LocalDeviceStatus> {
    if (this.closed) throw new Error('Hub 正在关闭')
    if (!this.hubPort) throw new Error('Hub 监听端口尚未就绪')
    if (!record.local) throw new Error('设备缺少本机目录配置')
    if (!await this.supported()) throw new Error('当前 Hub 未启用本机直连运行时')
    this.disconnect(scope, record.nodeId)
    const entry: ManagedLocal = {
      scope,
      nodeId: record.nodeId,
      status: { state: 'starting' },
      pickedDirs: [],
      attempts: 0,
      stopped: false,
    }
    this.workers.set(this.key(scope, record.nodeId), entry)
    return this.launch(entry, record, token)
  }

  async reconnect(scope: string, nodeId: string, ownerId?: string): Promise<LocalDeviceStatus> {
    const { record, token } = await this.admissions.rotateLocalToken(scope, nodeId, ownerId)
    return this.connect(scope, record, token)
  }

  disconnect(scope: string, nodeId: string): void {
    const k = this.key(scope, nodeId)
    const entry = this.workers.get(k)
    if (!entry) return
    entry.stopped = true
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.retryTimer = undefined
    entry.status = { state: 'stopped' }
    entry.controller?.abort()
    entry.controller = undefined
    if (entry.child && entry.child.exitCode === null && entry.child.signalCode === null) {
      const child = entry.child
      try { child.kill('SIGTERM') } catch {}
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch {}
        }
      }, 1500).unref()
    }
    this.workers.delete(k)
  }

  async close(): Promise<void> {
    this.closed = true
    const pending: Promise<void>[] = []
    for (const entry of this.workers.values()) {
      if (entry.running) pending.push(entry.running)
    }
    for (const key of [...this.workers.keys()]) {
      const [scope, nodeId] = key.split('\0')
      if (scope && nodeId) this.disconnect(scope, nodeId)
    }
    await Promise.allSettled(pending)
  }

  private scheduleRetry(entry: ManagedLocal, message: string): void {
    if (entry.stopped || this.closed) return
    entry.attempts++
    const delayMs = Math.min(30_000, this.backoffBaseMs * Math.pow(2, Math.min(entry.attempts - 1, 4)))
    entry.status = { state: 'reconnecting', lastError: message }
    entry.retryTimer = setTimeout(() => {
      if (entry.stopped || this.closed) return
      void this.admissions.rotateLocalToken(entry.scope, entry.nodeId)
        .then(({ record: fresh, token: freshToken }) => {
          if (!entry.stopped && !this.closed) void this.launch(entry, fresh, freshToken)
        })
        .catch(() => { entry.status = { state: 'error', lastError: '本机设备登记已失效' } })
    }, delayMs)
    entry.retryTimer.unref()
  }

  private async launch(entry: ManagedLocal, record: Enrolled, token: string): Promise<LocalDeviceStatus> {
    entry.generation = record.generation
    entry.pickedDirs = record.pickedDirs ?? []
    const config = record.local!
    const project = expandHome(config.projectDir)
    if (!await isDirectory(project)) {
      entry.status = { state: 'error', lastError: `本机工作目录不存在：${config.projectDir}` }
      return { ...entry.status }
    }
    if (entry.stopped || this.closed) return { ...entry.status }
    const dirs = config.dirs?.filter(dir => !record.pickedDirs?.includes(dir)).map(expandHome)
    const workspaceRoots = config.workspaceRoots?.map(expandHome)
    const launchOptions: LocalWorkerLaunchOptions = {
      hub: `http://127.0.0.1:${this.hubPort!}`,
      space: entry.scope,
      node: entry.nodeId,
      harness: record.harness,
      project,
      token,
      ...(dirs?.length ? { dirs } : {}),
      ...(workspaceRoots?.length ? { workspaceRoots } : {}),
      concurrency: config.concurrency ?? 2,
    }
    entry.status = { state: 'connected', startedAt: new Date().toISOString() }

    if (this.runner) {
      launchOptions.getLocalDirs = () => entry.pickedDirs
      const controller = new AbortController()
      entry.controller = controller
      const task = this.runner(launchOptions, controller.signal)
        .then(() => {
          if (entry.controller !== controller || entry.stopped || this.closed) return
          this.scheduleRetry(entry, '本机工作进程已退出，正在自动恢复')
        })
        .catch((error: unknown) => {
          if (entry.controller !== controller || entry.stopped || this.closed) return
          const msg = error instanceof Error ? error.message : String(error)
          // 目录或用法配置错误不死循环重拉
          if (error instanceof Error && error.name === 'UsageError') {
            entry.status = { state: 'error', lastError: msg }
          } else {
            this.scheduleRetry(entry, msg.slice(0, 260))
          }
        })
      entry.running = task
      return { ...entry.status }
    }

    // 独立脚本不支持热更新，启动时仍带上未被移动或替换的自选目录。
    const scriptDirs = [...(launchOptions.dirs ?? [])]
    for (const dir of entry.pickedDirs) {
      if (await realpath(dir).catch(() => undefined) === dir && await isDirectory(dir)) scriptDirs.push(dir)
    }
    if (entry.stopped || this.closed) return { ...entry.status }
    const args = [
      this.scriptPath!, 'worker',
      '--hub', launchOptions.hub,
      '--space', launchOptions.space,
      '--node', launchOptions.node,
      '--harness', launchOptions.harness,
      '--project', launchOptions.project,
      ...scriptDirs.flatMap(dir => ['--dir', dir]),
      ...(launchOptions.workspaceRoots?.flatMap(root => ['--workspace-root', root]) ?? []),
      '--concurrency', String(launchOptions.concurrency ?? 2),
    ]
    let stderr = ''
    let child: ChildProcess
    try {
      child = spawn(process.execPath, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    } catch (error) {
      entry.status = { state: 'error', lastError: `无法启动本机工作进程：${error instanceof Error ? error.message : String(error)}` }
      return { ...entry.status }
    }
    entry.child = child
    child.stdin?.on('error', () => {})
    child.stdin?.end(`${token}\n`)
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk
      if (stderr.length > 4096) stderr = stderr.slice(-4096)
    })
    child.once('error', (error) => {
      if (entry.child !== child) return
      entry.status = { state: 'error', lastError: `无法启动本机工作进程：${error.message}` }
    })
    child.once('close', (code, signal) => {
      if (entry.child !== child) return
      entry.child = undefined
      if (entry.stopped || this.closed) return
      const last = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1)
      const msg = last ?? `本机工作进程已退出（${signal ?? code ?? 'unknown'}）`
      if (code === 2) entry.status = { state: 'error', lastError: msg }
      else this.scheduleRetry(entry, msg.slice(0, 260))
    })
    return { ...entry.status }
  }
}
