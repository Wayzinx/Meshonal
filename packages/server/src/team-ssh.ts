import { spawn, type ChildProcess } from 'node:child_process'
import { randomInt } from 'node:crypto'
import type { Enrolled, TeamAdmissions } from './team-admissions.js'

export type SshConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped'

export interface SshDeviceStatus {
  state: SshConnectionState
  lastError?: string
  remotePort?: number
  connectedAt?: string
}

export interface SshSpawnOptions {
  sshBin?: string
  spawnFn?: typeof spawn
  /** 首次直连时等待快速失败诊断的窗口（毫秒）。 */
  probeMs?: number
  /** 断线自动重连的基础退避毫秒。 */
  backoffBaseMs?: number
}

interface ManagedTunnel {
  spaceId: string
  nodeId: string
  status: SshDeviceStatus
  child?: ChildProcess
  retryTimer?: ReturnType<typeof setTimeout>
  attempts: number
  stopped: boolean
}

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const fileSafe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_')

const pickRemotePort = () => randomInt(24_000, 58_000)

/**
 * 构造远端设备零手工引导脚本：
 * - 自动补齐常见非交互 SSH 缺失的 Node / Agent 路径（nvm / fnm / volta / .local / homebrew）
 * - 通过同一条 SSH 反向加密隧道拉取最新版零依赖 meshonal-link.mjs（绕过远端 HTTP_PROXY）
 * - 以 worker 模式 exec 拉起，由 Hub 经 stdin 传入临时随机 token（不落命令行与磁盘）
 */
export function buildRemoteSshScript(options: {
  spaceId: string
  nodeId: string
  harness: string
  projectDir: string
  remotePort: number
  tags?: string[]
  concurrency?: number
  worktree?: boolean
}): string {
  const { spaceId, nodeId, harness, projectDir, remotePort, tags, concurrency, worktree } = options
  const hubUrl = `http://127.0.0.1:${remotePort}`
  const workerArgs = [
    'worker',
    '--hub', hubUrl,
    '--space', spaceId,
    '--node', nodeId,
    '--harness', harness,
    '--project', '"$PROJ"',
    ...(tags?.flatMap(tag => ['--tag', shQuote(tag)]) ?? []),
    ...(concurrency !== undefined ? ['--concurrency', String(concurrency)] : []),
    ...(worktree ? ['--worktree'] : []),
  ]
  const quotedArgs = workerArgs.map(arg => arg === '"$PROJ"' || arg.startsWith("'") ? arg : shQuote(arg)).join(' ')
  const script = [
    'set -eu',
    'for d in "$HOME/.fnm/current/bin" "$HOME/.volta/bin" "$HOME/.local/bin" "$HOME/.npm-global/bin" "$HOME/.bun/bin" /opt/homebrew/bin /usr/local/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done',
    'NVM_BIN=$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
    '[ -n "$NVM_BIN" ] && [ -d "$NVM_BIN" ] && PATH="$NVM_BIN:$PATH"',
    'export PATH',
    'if ! command -v node >/dev/null 2>&1; then echo "远端机器未安装 Node.js (>=20.12)" >&2; exit 127; fi',
    'DIR="$HOME/.meshonal-link"',
    'mkdir -p "$DIR" && chmod 700 "$DIR"',
    'LINK="$DIR/meshonal-link.mjs"',
    `URL=${shQuote(`${hubUrl}/downloads/meshonal-link.mjs`)}`,
    'if command -v curl >/dev/null 2>&1; then',
    '  curl --noproxy "*" -fsSL "$URL" -o "$LINK.tmp"',
    'else',
    '  HTTP_PROXY= HTTPS_PROXY= http_proxy= https_proxy= ALL_PROXY= all_proxy= node -e "const fs=require(\'node:fs\');fetch(process.argv[1]).then(r=>{if(!r.ok)throw new Error(\'HTTP \'+r.status);return r.text()}).then(t=>fs.writeFileSync(process.argv[2],t))" "$URL" "$LINK.tmp"',
    'fi',
    'mv -f "$LINK.tmp" "$LINK"',
    `PROJ=${shQuote(projectDir)}`,
    // 不能写 ${PROJ#~/}：模式里的 ~ 会先被展开成 $HOME，前缀永远匹配不上
    'case "$PROJ" in "~/"*) PROJ="$HOME/${PROJ#??}" ;; esac',
    'if [ ! -d "$PROJ" ]; then echo "远端项目目录不存在：$PROJ" >&2; exit 42; fi',
    // 每个节点只留一个 Worker：SSH 不分配 pty、token 写完就关 stdin，断线时远端进程收不到任何信号，
    // 不清理的话 Hub 每重连一次就多一个连着死端口空转的进程。核对命令行确实是本节点的 Worker 才结束它；
    // 锚点用展开后的 $LINK 路径，本脚本自身的命令行里只有字面的 $LINK，不会误杀正在引导的 shell
    `PIDFILE="$DIR"/${shQuote(`worker-${fileSafe(spaceId)}-${fileSafe(nodeId)}.pid`)}`,
    'OLD=$(cat "$PIDFILE" 2>/dev/null || true)',
    'case "$OLD" in',
    "  ''|*[!0-9]*) ;;",
    `  *) case "$(ps -ww -p "$OLD" -o command= 2>/dev/null || true)" in *"$LINK worker --hub "*${shQuote(` --space ${spaceId} --node ${nodeId} `)}*) kill "$OLD" 2>/dev/null || true ;; esac ;;`,
    'esac',
    'echo $$ > "$PIDFILE"',
    `exec node "$LINK" ${quotedArgs}`,
  ].join('\n')
  return `sh -c ${shQuote(script)}`
}

export function buildSshArgs(options: {
  target: string
  port?: number
  hubPort: number
  remotePort: number
  remoteCommand: string
}): string[] {
  return [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(options.port !== undefined ? ['-p', String(options.port)] : []),
    '-R', `127.0.0.1:${options.remotePort}:127.0.0.1:${options.hubPort}`,
    '--',
    options.target,
    options.remoteCommand,
  ]
}

function summarizeSshError(stderr: string, code: number | null, signal: NodeJS.Signals | null): string {
  const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const last = lines.at(-1)
  if (last) {
    if (/Permission denied/i.test(stderr)) return `SSH 认证失败（请确认本机已配置免密私钥或 ssh-agent）：${last}`
    if (/Could not resolve hostname|Connection refused|Operation timed out|Connection timed out/i.test(stderr)) {
      return `无法连接到目标主机：${last}`
    }
    if (/remote port forwarding failed/i.test(stderr)) return `远端端口转发失败：${last}`
    return last.slice(0, 260)
  }
  return `SSH 连接已退出（${signal ?? code ?? 'unknown'}）`
}

/**
 * Hub 托管 SSH 直连管理器（对标 Persona 原生 SSH 接入）：
 * 由 Hub 主动使用本机 SSH 连接云机 / devbox，自动拉起远端 Link 并断线重连。
 */
export class SshDeviceManager {
  private readonly tunnels = new Map<string, ManagedTunnel>()
  private hubPort: number | undefined
  private closed = false
  private readonly sshBin: string
  private readonly spawnFn: typeof spawn
  private readonly probeMs: number
  private readonly backoffBaseMs: number

  constructor(private readonly admissions: TeamAdmissions, options: SshSpawnOptions = {}) {
    this.sshBin = options.sshBin ?? 'ssh'
    this.spawnFn = options.spawnFn ?? spawn
    this.probeMs = options.probeMs ?? 1200
    this.backoffBaseMs = options.backoffBaseMs ?? 3000
  }

  private key(spaceId: string, nodeId: string): string {
    return `${spaceId}\0${nodeId}`
  }

  setHubPort(port: number): void {
    this.hubPort = port
  }

  status(spaceId: string, nodeId: string): SshDeviceStatus | undefined {
    const entry = this.tunnels.get(this.key(spaceId, nodeId))
    return entry ? { ...entry.status } : undefined
  }

  async startSpace(spaceId: string): Promise<void> {
    if (this.closed || !this.hubPort) return
    const entries = await this.admissions.listSshEntries(spaceId).catch(() => [])
    for (const entry of entries) {
      if (this.tunnels.has(this.key(spaceId, entry.nodeId))) continue
      void this.reconnect(spaceId, entry.nodeId).catch(() => {})
    }
  }

  async connect(spaceId: string, record: Enrolled, token: string): Promise<SshDeviceStatus> {
    if (this.closed) throw new Error('Hub 正在关闭')
    if (!this.hubPort) throw new Error('Hub 监听端口尚未就绪')
    if (!record.ssh) throw new Error('设备缺少 SSH 配置')
    this.disconnect(spaceId, record.nodeId)
    const entry: ManagedTunnel = {
      spaceId,
      nodeId: record.nodeId,
      status: { state: 'connecting' },
      attempts: 0,
      stopped: false,
    }
    this.tunnels.set(this.key(spaceId, record.nodeId), entry)
    return this.launch(entry, record, token, true)
  }

  async reconnect(spaceId: string, nodeId: string): Promise<SshDeviceStatus> {
    const { record, token } = await this.admissions.rotateSshToken(spaceId, nodeId)
    return this.connect(spaceId, record, token)
  }

  disconnect(spaceId: string, nodeId: string): void {
    const k = this.key(spaceId, nodeId)
    const entry = this.tunnels.get(k)
    if (!entry) return
    entry.stopped = true
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.retryTimer = undefined
    entry.status = { state: 'stopped' }
    if (entry.child && entry.child.exitCode === null && entry.child.signalCode === null) {
      const child = entry.child
      try { child.kill('SIGTERM') } catch {}
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch {}
        }
      }, 1500).unref()
    }
    this.tunnels.delete(k)
  }

  async close(): Promise<void> {
    this.closed = true
    for (const key of [...this.tunnels.keys()]) {
      const [spaceId, nodeId] = key.split('\0')
      if (spaceId && nodeId) this.disconnect(spaceId, nodeId)
    }
  }

  private launch(entry: ManagedTunnel, record: Enrolled, token: string, waitProbe: boolean): Promise<SshDeviceStatus> {
    const ssh = record.ssh!
    const remotePort = pickRemotePort()
    const remoteCommand = buildRemoteSshScript({
      spaceId: entry.spaceId,
      nodeId: entry.nodeId,
      harness: record.harness,
      projectDir: ssh.projectDir,
      remotePort,
      tags: record.tags,
      concurrency: ssh.concurrency ?? (record.harness === 'auto' ? 2 : 1),
      worktree: ssh.worktree ?? true,
    })
    const args = buildSshArgs({
      target: ssh.target,
      port: ssh.port,
      hubPort: this.hubPort!,
      remotePort,
      remoteCommand,
    })

    let stderr = ''
    let child: ChildProcess
    try {
      child = this.spawnFn(this.sshBin, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    } catch (error) {
      entry.status = { state: 'error', lastError: `无法启动本机 ssh：${error instanceof Error ? error.message : String(error)}` }
      return Promise.resolve({ ...entry.status })
    }

    entry.child = child
    entry.status = { state: 'connecting', remotePort, connectedAt: new Date().toISOString() }

    child.stdin?.on('error', () => {})
    child.stdin?.end(`${token}\n`)
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk
      if (stderr.length > 4096) stderr = stderr.slice(-4096)
    })

    const earlyExit = new Promise<void>((resolve) => {
      let done = false
      const settle = () => { if (!done) { done = true; resolve() } }
      child.once('error', (error) => {
        if (entry.child !== child) return
        entry.status = { state: 'error', lastError: `无法启动本机 ssh：${error.message}` }
        settle()
      })
      child.once('close', (code, signal) => {
        if (entry.child !== child) return
        entry.child = undefined
        if (entry.stopped || this.closed) { settle(); return }
        const message = summarizeSshError(stderr, code, signal)
        const nonRetryable = code === 42 || code === 127 || /Permission denied|Host key verification failed/i.test(stderr)
        entry.attempts++
        if (nonRetryable) {
          entry.status = { state: 'error', lastError: message }
        } else {
          const delayMs = Math.min(30_000, this.backoffBaseMs * Math.pow(2, Math.min(entry.attempts - 1, 4)))
          entry.status = { state: 'reconnecting', lastError: message }
          entry.retryTimer = setTimeout(() => {
            if (entry.stopped || this.closed) return
            void this.admissions.rotateSshToken(entry.spaceId, entry.nodeId)
              .then(({ record: fresh, token: freshToken }) => {
                if (!entry.stopped && !this.closed) void this.launch(entry, fresh, freshToken, false)
              })
              .catch(() => { entry.status = { state: 'error', lastError: 'SSH 设备登记已失效' } })
          }, delayMs)
          entry.retryTimer.unref()
        }
        settle()
      })
      if (waitProbe) {
        const timer = setTimeout(() => {
          if (!done && entry.child === child && entry.status.state === 'connecting') {
            entry.status = { state: 'connected', remotePort, connectedAt: entry.status.connectedAt }
          }
          settle()
        }, this.probeMs)
        timer.unref()
      } else {
        settle()
      }
    })

    return earlyExit.then(() => ({ ...entry.status }))
  }
}
