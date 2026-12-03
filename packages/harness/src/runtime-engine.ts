import { access, readdir, readFile, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { ExternalSessionView, TerminalMenuPrompt } from '@meshonal/core'

export type HerdrPaneState = 'idle' | 'working' | 'blocked' | 'done' | 'unknown'

export interface HerdrPaneInfo {
  paneId: string
  name?: string
  cwd?: string
  state: HerdrPaneState
}

export interface RuntimeEngineStatus {
  engine: 'direct' | 'herdr'
  available: boolean
  fallbackUsed: boolean
  socketPath?: string
  reason?: string
}

export function defaultHerdrSocketPath(): string {
  return process.env.HERDR_SOCKET_PATH || join(homedir(), '.config', 'herdr', 'herdr.sock')
}

/**
 * 可选 herdr 常驻 PTY 客户端（docs/design/40 §3.1）：
 * - 严格走纯 Node Unix Socket NDJSON，不引入外部 npm 依赖；
 * - 未装 herdr 或 socket 不可达时上层 100% 无感回退 DirectProcessEngine；
 * - 严守 36 §6：状态以结构化事件流与 herdr 显式 Socket 状态为准，绝不靠屏幕正则当主状态机。
 */
export class HerdrSocketClient {
  constructor(readonly socketPath = defaultHerdrSocketPath()) {}

  async available(): Promise<boolean> {
    try {
      await access(this.socketPath)
      return await new Promise<boolean>((resolve) => {
        const sock = createConnection(this.socketPath)
        const timer = setTimeout(() => { sock.destroy(); resolve(false) }, 500)
        sock.once('connect', () => { clearTimeout(timer); sock.end(); resolve(true) })
        sock.once('error', () => { clearTimeout(timer); resolve(false) })
      })
    } catch {
      return false
    }
  }

  async rpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const sock = createConnection(this.socketPath)
      let buffer = ''
      let settled = false
      const done = (err?: Error, value?: T) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        sock.destroy()
        if (err) reject(err)
        else resolve(value as T)
      }
      const timer = setTimeout(() => done(new Error(`herdr socket 请求超时（${method}）`)), timeoutMs)
      sock.once('error', (err) => done(err))
      sock.once('connect', () => {
        sock.write(`${JSON.stringify({ id: 1, method, params })}\n`)
      })
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        const nl = buffer.indexOf('\n')
        if (nl === -1) return
        const line = buffer.slice(0, nl).trim()
        try {
          const parsed = JSON.parse(line) as { result?: T; error?: { message?: string } }
          if (parsed.error) done(new Error(parsed.error.message ?? `herdr rpc error (${method})`))
          else done(undefined, (parsed.result ?? parsed) as T)
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
  }

  async listPanes(): Promise<HerdrPaneInfo[]> {
    const res = await this.rpc<{ panes?: HerdrPaneInfo[] }>('pane.list')
    return Array.isArray(res.panes) ? res.panes : []
  }

  async sendInput(paneId: string, text: string): Promise<void> {
    await this.rpc('pane.send', { paneId, text })
  }
}

/** 按配置解析运行时底座：auto 下探测 herdr 可用则启用，否则无感回退纯 Node direct。 */
export async function resolveRuntimeEngine(
  mode: 'auto' | 'direct' | 'herdr' = 'auto',
  socketPath = defaultHerdrSocketPath(),
): Promise<RuntimeEngineStatus> {
  if (mode === 'direct') return { engine: 'direct', available: true, fallbackUsed: false }
  const client = new HerdrSocketClient(socketPath)
  const ok = await client.available()
  if (ok) return { engine: 'herdr', available: true, fallbackUsed: false, socketPath }
  if (mode === 'herdr') {
    return { engine: 'direct', available: true, fallbackUsed: true, socketPath, reason: `herdr socket 不可达（${socketPath}），已安全回退纯 Node 运行时` }
  }
  return { engine: 'direct', available: true, fallbackUsed: false, reason: '未检测到 herdr，使用纯 Node 运行时' }
}

const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g

/**
 * 终端交互确认菜单辅助提取器（docs/design/40 §3.1）：
 * 仅在用户主动附着终端或 Socket 显式报告 blocked 时触发，把文件夹信任、编号菜单与 (y/N) 转成一键卡片。
 */
export function detectTerminalMenuPrompt(rawScreen: string): TerminalMenuPrompt | undefined {
  const clean = rawScreen.replace(ANSI_RE, '').replace(/\r\n/g, '\n')
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean).slice(-30)
  if (!lines.length) return undefined

  const joined = lines.join('\n')
  if (/trust this (?:folder|workspace|directory)/i.test(joined) || /Do you trust the files in this folder/i.test(joined)) {
    return {
      kind: 'folder_trust',
      title: 'Agent 正在等待信任工作目录确认',
      options: [
        { label: '信任并继续', key: '1\n' },
        { label: '拒绝', key: '2\n' },
      ],
    }
  }

  // 匹配连续编号选项（如 `1. Allow once` / `> 2. Deny`）
  const numbered: Array<{ label: string; key: string }> = []
  let title = 'Agent 正在等待选择操作'
  for (let i = 0; i < lines.length; i++) {
    const m = /^[>❯*\s]*([1-9])[.)]\s+(.+)$/.exec(lines[i]!)
    if (m) {
      if (numbered.length === 0 && i > 0) title = lines[i - 1]!.slice(0, 120)
      numbered.push({ key: `${m[1]}\n`, label: m[2]!.trim().slice(0, 80) })
    } else if (numbered.length >= 2) {
      break
    } else {
      numbered.length = 0
    }
  }
  if (numbered.length >= 2) return { kind: 'numbered_menu', title, options: numbered }

  const lastLine = lines.at(-1)!
  if (/\([yY]\/[nN]\)\s*[:?]?\s*$/.test(lastLine) || /\[[yY]\/[nN]\]\s*[:?]?\s*$/.test(lastLine)) {
    return {
      kind: 'yes_no',
      title: lastLine.slice(0, 120),
      options: [
        { label: '确认 (y)', key: 'y\n' },
        { label: '取消 (n)', key: 'n\n' },
      ],
    }
  }
  return undefined
}

async function collectJsonlFiles(dir: string, maxDepth: number, out: string[] = []): Promise<string[]> {
  if (maxDepth < 0) return out
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) await collectJsonlFiles(full, maxDepth - 1, out)
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full)
  }
  return out
}

async function parseSessionMeta(harness: string, filePath: string): Promise<ExternalSessionView | undefined> {
  try {
    const info = await stat(filePath)
    const raw = (await readFile(filePath, 'utf8')).slice(0, 32_768)
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
    let cwd = ''
    let sessionId = basename(filePath, '.jsonl')
    let lastPreview = ''
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>
        if (typeof obj.cwd === 'string' && !cwd) cwd = obj.cwd
        if (typeof obj.sessionId === 'string') sessionId = obj.sessionId
        if (typeof obj.session_id === 'string') sessionId = obj.session_id
        if (typeof obj.payload === 'object' && obj.payload && typeof (obj.payload as Record<string, unknown>).cwd === 'string' && !cwd) {
          cwd = String((obj.payload as Record<string, unknown>).cwd)
        }
        const text = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : undefined
        if (text) lastPreview = text.replace(/\s+/g, ' ').trim().slice(0, 140)
      } catch {}
    }
    if (!cwd) cwd = basename(join(filePath, '..'))
    return {
      harness,
      sessionId,
      cwd,
      projectName: basename(cwd) || cwd,
      updatedAt: info.mtime.toISOString(),
      transcriptPath: filePath,
      ...(lastPreview ? { lastPreview } : {}),
    }
  } catch {
    return undefined
  }
}

/** 扫描本机原生 CLI 会话（Claude Code / Codex / Antigravity），支持控制台只读旁观与一键接管。 */
export async function discoverExternalSessions(opts: { homeDir?: string; maxSessions?: number } = {}): Promise<ExternalSessionView[]> {
  const home = opts.homeDir ?? homedir()
  const max = opts.maxSessions ?? 20
  const sources: Array<{ harness: string; dir: string; depth: number }> = [
    { harness: 'claude-code', dir: join(home, '.claude', 'projects'), depth: 2 },
    { harness: 'codex', dir: join(home, '.codex', 'sessions'), depth: 4 },
    { harness: 'antigravity', dir: join(home, '.gemini', 'antigravity-cli', 'brain'), depth: 3 },
  ]
  const found: ExternalSessionView[] = []
  for (const src of sources) {
    const files = await collectJsonlFiles(src.dir, src.depth)
    for (const f of files.slice(0, 50)) {
      const meta = await parseSessionMeta(src.harness, f)
      if (meta) found.push(meta)
    }
  }
  return found.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, max)
}

/** 生成用于接管外部原生会话的标准恢复命令参数数组（绝不拼 shell 字符串）。 */
export function buildTakeoverResumeArgs(session: Pick<ExternalSessionView, 'harness' | 'sessionId'>): { bin: string; args: string[] } {
  if (session.harness === 'claude-code') return { bin: 'claude', args: ['--resume', session.sessionId] }
  if (session.harness === 'codex') return { bin: 'codex', args: ['resume', session.sessionId] }
  if (session.harness === 'antigravity') return { bin: 'agy', args: ['--conversation', session.sessionId] }
  throw new Error(`暂不支持自动接管该外部会话类型：${session.harness}`)
}
