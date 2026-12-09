import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { StringDecoder } from 'node:string_decoder'
import {
  nodeFollowupStore,
  sanitizeJsonReplacer,
  type Actor,
  type NodeState,
  type NodeTerminalView,
  type ProjectStores,
  type TerminalMenuPrompt,
} from '@meshonal/core'
import { agentSearchPath, detectTerminalMenuPrompt } from '@meshonal/harness'
import { HttpError } from './http.js'
import { run } from './read-model.js'
import type { WebSocketPeer } from './ws-server.js'

export type NodeTerminalMode = 'shell' | 'resume'

export type NodeTerminalStreamEvent =
  | { type: 'snapshot'; terminal: NodeTerminalView }
  | { type: 'output'; paneId: string; data: string }
  | { type: 'prompt'; paneId: string; prompt: TerminalMenuPrompt | null }
  | { type: 'exit'; paneId: string; exitCode: number | null }

const SNAPSHOT_LIMIT = 64 * 1024
const IDLE_TTL_MS = 30 * 60_000
const EXITED_TTL_MS = 10 * 60_000
const PROMPT_DEBOUNCE_MS = 80

// 零外部依赖 Python3 PTY 桥接：stdin 收 NDJSON 控制帧（输入与 TIOCSWINSZ），stdout 输出真实 PTY 原始字节。
const PYTHON_PTY_BRIDGE = `
import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios

cols = max(20, min(400, int(sys.argv[1])))
rows = max(6, min(200, int(sys.argv[2])))
argv = sys.argv[3:]

pid, master = pty.fork()
if pid == 0:
    try:
        os.execvp(argv[0], argv)
    except OSError as e:
        os.write(2, f"exec failed ({argv[0]}): {e}\\n".encode("utf-8", "replace"))
        os._exit(127)

def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            n = os.write(fd, view)
            if n <= 0:
                break
            view = view[n:]
        except BlockingIOError:
            select.select([], [fd], [], 0.1)
        except OSError:
            break

def set_size(c, r):
    try:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        os.killpg(pid, signal.SIGWINCH)
    except OSError:
        pass

set_size(cols, rows)
os.set_blocking(master, False)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
os.set_blocking(stdin_fd, False)
in_buf = b""
stdin_open = True

def cleanup(*_):
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass

signal.signal(signal.SIGTERM, cleanup)
signal.signal(signal.SIGINT, cleanup)
signal.signal(signal.SIGHUP, cleanup)

while True:
    rlist = [master] + ([stdin_fd] if stdin_open else [])
    try:
        readable, _, _ = select.select(rlist, [], [], 0.2)
    except (OSError, InterruptedError):
        continue
    if master in readable:
        try:
            data = os.read(master, 8192)
            if not data:
                break
            write_all(stdout_fd, data)
        except OSError as e:
            if e.errno in (errno.EIO, errno.EBADF):
                break
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                break
    if stdin_fd in readable:
        try:
            chunk = os.read(stdin_fd, 8192)
        except OSError:
            chunk = b""
        if not chunk:
            stdin_open = False
            cleanup()
            try:
                os.close(master)
            except OSError:
                pass
            break
        else:
            in_buf += chunk
            while b"\\n" in in_buf:
                line, in_buf = in_buf.split(b"\\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                t = msg.get("t")
                if t == "i":
                    raw = base64.b64decode(msg.get("d", ""))
                    if raw:
                        write_all(master, raw)
                elif t == "r":
                    c = max(20, min(400, int(msg.get("c", cols))))
                    r = max(6, min(200, int(msg.get("r", rows))))
                    set_size(c, r)
    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            while True:
                try:
                    tail = os.read(master, 8192)
                    if not tail:
                        break
                    write_all(stdout_fd, tail)
                except OSError:
                    break
            code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
            sys.exit(code if code >= 0 else 128 + (-code))
    except ChildProcessError:
        break
`.trim()

interface ActivePane {
  key: string
  paneId: string
  runId: string
  nodeId: string
  mode: NodeTerminalMode
  command: string
  cwd: string
  startedAt: string
  cols: number
  rows: number
  running: boolean
  exitCode: number | null
  snapshot: string
  prompt?: TerminalMenuPrompt
  lastActiveAt: number
  exitedAt?: number
  usesPtyBridge: boolean
  proc: ChildProcess
  decoder: StringDecoder
  promptTimer?: ReturnType<typeof setTimeout>
  subscribers: Set<(event: NodeTerminalStreamEvent) => void>
}

const panes = new Map<string, ActivePane>()
let pythonPtyAvailable: Promise<boolean> | undefined

const keyOf = (stores: ProjectStores, runId: string, nodeId: string) => `${stores.projectDir}\0${runId}\0${nodeId}`
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(value)))

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function hasPythonPty(): Promise<boolean> {
  if (process.env.MESHONAL_TERMINAL_NO_PTY === '1') return Promise.resolve(false)
  pythonPtyAvailable ??= new Promise<boolean>((resolve) => {
    const child = spawn('python3', ['-c', 'import pty, termios, fcntl'], { stdio: 'ignore' })
    child.once('error', () => resolve(false))
    child.once('exit', (code) => resolve(code === 0))
  })
  return pythonPtyAvailable
}

/** 根据原节点 harness 与 sessionId 生成安全 argv（不经 shell 拼接，避免注入）。 */
export function buildResumeArgv(harness: string | undefined, sessionId: string | undefined): string[] | undefined {
  if (!harness || !sessionId || harness.startsWith('remote:') || /\0/.test(sessionId)) return undefined
  if (harness === 'claude-code' || harness.startsWith('claude-code.')) return ['claude', '--resume', sessionId]
  if (harness === 'codex') return ['codex', 'resume', sessionId]
  if (harness === 'trae') return ['traecli', 'resume', sessionId]
  return undefined
}

async function resolveNodeCwd(stores: ProjectStores, node: NodeState): Promise<string> {
  if (node.worktree?.path) {
    try {
      await access(node.worktree.path)
      return node.worktree.path
    } catch { /* worktree 已被清理时退回项目根目录 */ }
  }
  return stores.projectDir
}

async function resolveInteractiveShell(): Promise<string> {
  const candidates = [process.env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh'].filter((v): v is string => Boolean(v))
  for (const bin of candidates) {
    try {
      await access(bin)
      return bin
    } catch { /* 尝试下一个候选 shell */ }
  }
  return '/bin/sh'
}

function paneView(pane: ActivePane): NodeTerminalView {
  return {
    paneId: pane.paneId,
    runId: pane.runId,
    nodeId: pane.nodeId,
    mode: pane.mode,
    command: pane.command,
    cwd: pane.cwd,
    running: pane.running,
    exitCode: pane.exitCode,
    startedAt: pane.startedAt,
    cols: pane.cols,
    rows: pane.rows,
    snapshot: pane.snapshot,
    ...(pane.prompt ? { prompt: pane.prompt } : {}),
  }
}

function broadcast(pane: ActivePane, event: NodeTerminalStreamEvent): void {
  for (const fn of pane.subscribers) {
    try { fn(event) } catch { /* 单个订阅者异常不影响其他客户端 */ }
  }
}

function appendSnapshot(pane: ActivePane, text: string): void {
  if (!text) return
  pane.snapshot += text
  if (pane.snapshot.length > SNAPSHOT_LIMIT) {
    const sliced = pane.snapshot.slice(-SNAPSHOT_LIMIT)
    const nl = sliced.indexOf('\n')
    pane.snapshot = nl >= 0 && nl < 4096 ? sliced.slice(nl + 1) : sliced
  }
}

function schedulePromptDetect(pane: ActivePane): void {
  if (pane.promptTimer) clearTimeout(pane.promptTimer)
  pane.promptTimer = setTimeout(() => {
    pane.promptTimer = undefined
    if (!pane.running) return
    const next = detectTerminalMenuPrompt(pane.snapshot)
    if (JSON.stringify(next ?? null) !== JSON.stringify(pane.prompt ?? null)) {
      pane.prompt = next
      broadcast(pane, { type: 'prompt', paneId: pane.paneId, prompt: next ?? null })
    }
  }, PROMPT_DEBOUNCE_MS)
  pane.promptTimer.unref()
}

function terminatePane(pane: ActivePane): void {
  if (pane.promptTimer) {
    clearTimeout(pane.promptTimer)
    pane.promptTimer = undefined
  }
  if (!pane.running) return
  try { pane.proc.stdin?.end() } catch { /* 忽略已关闭管道 */ }
  try { pane.proc.kill('SIGTERM') } catch { /* 忽略已退出进程 */ }
  const timer = setTimeout(() => {
    if (pane.running) {
      try { pane.proc.kill('SIGKILL') } catch { /* 忽略 */ }
    }
  }, 1500)
  timer.unref()
}

async function appendActiveAuditEvent(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  actor: Actor,
  event:
    | { type: 'terminal.attached'; data: { paneId: string; deviceId?: string; mode: 'read' | 'write' } }
    | { type: 'terminal.prompt_answered'; data: { paneId: string; choice: string } },
): Promise<void> {
  // 仅对仍在活跃期的运行追加审计事件，避免破坏已完成运行的冻结哈希链。
  try {
    const state = await stores.runs.get(runId)
    if (!state || (state.status !== 'running' && state.status !== 'waiting_human')) return
    await stores.events.append(runId, { ...event, actor, nodeId })
  } catch { /* 审计附加失败不阻塞交互终端操作 */ }
}

const reaper = setInterval(() => {
  const now = Date.now()
  for (const [key, pane] of panes) {
    if (pane.running && now - pane.lastActiveAt > IDLE_TTL_MS && pane.subscribers.size === 0) {
      terminatePane(pane)
      panes.delete(key)
    } else if (!pane.running && pane.exitedAt && now - pane.exitedAt > EXITED_TTL_MS && pane.subscribers.size === 0) {
      panes.delete(key)
    }
  }
}, 5 * 60_000)
reaper.unref()

export async function getNodeTerminal(stores: ProjectStores, runId: string, nodeId: string): Promise<NodeTerminalView | null> {
  const state = await run(stores, runId)
  if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
  const pane = panes.get(keyOf(stores, state.runId, nodeId))
  return pane ? paneView(pane) : null
}

export async function startNodeTerminal(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  input: { mode?: NodeTerminalMode; cols?: number; rows?: number; restart?: boolean },
  actor: Actor,
): Promise<NodeTerminalView> {
  const state = await run(stores, runId)
  const node = Object.hasOwn(state.nodes, nodeId) ? state.nodes[nodeId] : undefined
  if (!node) throw new HttpError(404, '节点不存在')

  const key = keyOf(stores, state.runId, nodeId)
  const existing = panes.get(key)
  const mode: NodeTerminalMode = input.mode === 'resume' ? 'resume' : 'shell'
  if (existing && existing.running && !input.restart && existing.mode === mode) {
    existing.lastActiveAt = Date.now()
    return paneView(existing)
  }
  if (existing) {
    terminatePane(existing)
    panes.delete(key)
  }

  const record = await nodeFollowupStore(stores, state.runId, nodeId).read()
  const ref = record?.sessionRef ?? node.sessionRef
  const cwd = await resolveNodeCwd(stores, node)
  const cols = clamp(input.cols ?? 100, 20, 400)
  const rows = clamp(input.rows ?? 28, 6, 200)

  let argv: string[]
  if (mode === 'resume') {
    const resumeArgv = buildResumeArgv(ref?.harness, ref?.sessionId)
    if (!resumeArgv) throw new HttpError(409, '该节点当前没有可用的本机原生会话 ID，无法在网页终端中直接接管。')
    argv = resumeArgv
  } else {
    argv = [await resolveInteractiveShell()]
  }

  const command = argv.map((part, idx) => idx === 0 ? part : shellQuote(part)).join(' ')
  const usePty = await hasPythonPty()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: agentSearchPath(),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    MESHONAL_RUN_ID: state.runId,
    MESHONAL_NODE_ID: nodeId,
  }
  const proc = usePty
    ? spawn('python3', ['-u', '-c', PYTHON_PTY_BRIDGE, String(cols), String(rows), ...argv], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })

  const paneId = `pty-${randomUUID().slice(0, 12)}`
  const pane: ActivePane = {
    key,
    paneId,
    runId: state.runId,
    nodeId,
    mode,
    command,
    cwd,
    startedAt: new Date().toISOString(),
    cols,
    rows,
    running: true,
    exitCode: null,
    snapshot: '',
    lastActiveAt: Date.now(),
    usesPtyBridge: usePty,
    proc,
    decoder: new StringDecoder('utf8'),
    subscribers: new Set(),
  }
  panes.set(key, pane)

  const pushChunk = (chunk: Buffer) => {
    const text = pane.decoder.write(chunk)
    if (!text) return
    pane.lastActiveAt = Date.now()
    appendSnapshot(pane, text)
    broadcast(pane, { type: 'output', paneId: pane.paneId, data: text })
    schedulePromptDetect(pane)
  }

  proc.stdout?.on('data', pushChunk)
  proc.stderr?.on('data', pushChunk)
  proc.once('error', (error) => {
    const msg = `\r\n[终端启动失败] ${error.message}\r\n`
    appendSnapshot(pane, msg)
    broadcast(pane, { type: 'output', paneId: pane.paneId, data: msg })
  })
  proc.once('exit', (code) => {
    const tail = pane.decoder.end()
    if (tail) {
      appendSnapshot(pane, tail)
      broadcast(pane, { type: 'output', paneId: pane.paneId, data: tail })
    }
    pane.running = false
    pane.exitCode = code
    pane.exitedAt = Date.now()
    if (pane.promptTimer) {
      clearTimeout(pane.promptTimer)
      pane.promptTimer = undefined
    }
    if (pane.prompt) {
      pane.prompt = undefined
      broadcast(pane, { type: 'prompt', paneId: pane.paneId, prompt: null })
    }
    broadcast(pane, { type: 'exit', paneId: pane.paneId, exitCode: code })
  })

  await appendActiveAuditEvent(stores, state.runId, nodeId, actor, {
    type: 'terminal.attached',
    data: { paneId, ...(ref?.deviceId ? { deviceId: ref.deviceId } : {}), mode: 'write' },
  })
  return paneView(pane)
}

function sendRawInput(pane: ActivePane, data: string): void {
  if (!pane.running || !pane.proc.stdin || pane.proc.stdin.destroyed) {
    throw new HttpError(409, '终端进程已结束，请重新打开。')
  }
  if (pane.usesPtyBridge) {
    const line = JSON.stringify({ t: 'i', d: Buffer.from(data, 'utf8').toString('base64') }) + '\n'
    pane.proc.stdin.write(line)
  } else {
    pane.proc.stdin.write(data)
  }
}

function sendResize(pane: ActivePane, cols: number, rows: number): void {
  pane.cols = clamp(cols, 20, 400)
  pane.rows = clamp(rows, 6, 200)
  if (!pane.running || !pane.usesPtyBridge || !pane.proc.stdin || pane.proc.stdin.destroyed) return
  pane.proc.stdin.write(JSON.stringify({ t: 'r', c: pane.cols, r: pane.rows }) + '\n')
}

export async function writeNodeTerminal(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  input: { paneId?: string; data: string; promptChoice?: string },
  actor: Actor,
): Promise<{ ok: true }> {
  const state = await run(stores, runId)
  if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
  const pane = panes.get(keyOf(stores, state.runId, nodeId))
  if (!pane || (input.paneId && pane.paneId !== input.paneId)) throw new HttpError(404, '当前没有活跃的交互终端')
  pane.lastActiveAt = Date.now()
  sendRawInput(pane, input.data)
  if (input.promptChoice) {
    if (pane.prompt) {
      pane.prompt = undefined
      broadcast(pane, { type: 'prompt', paneId: pane.paneId, prompt: null })
    }
    await appendActiveAuditEvent(stores, state.runId, nodeId, actor, {
      type: 'terminal.prompt_answered',
      data: { paneId: pane.paneId, choice: input.promptChoice.slice(0, 120) },
    })
  }
  return { ok: true }
}

export async function resizeNodeTerminal(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  input: { paneId?: string; cols: number; rows: number },
): Promise<{ cols: number; rows: number }> {
  const state = await run(stores, runId)
  if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
  const pane = panes.get(keyOf(stores, state.runId, nodeId))
  if (!pane || (input.paneId && pane.paneId !== input.paneId)) throw new HttpError(404, '当前没有活跃的交互终端')
  pane.lastActiveAt = Date.now()
  sendResize(pane, input.cols, input.rows)
  return { cols: pane.cols, rows: pane.rows }
}

export async function closeNodeTerminal(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  paneId?: string,
): Promise<{ closed: boolean }> {
  const state = await run(stores, runId)
  if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
  const key = keyOf(stores, state.runId, nodeId)
  const pane = panes.get(key)
  if (!pane || (paneId && pane.paneId !== paneId)) return { closed: false }
  terminatePane(pane)
  panes.delete(key)
  return { closed: true }
}

export async function streamNodeTerminal(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  paneId: string | undefined,
  response: ServerResponse,
  connections: Set<() => void>,
): Promise<void> {
  const state = await run(stores, runId)
  if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
  const pane = panes.get(keyOf(stores, state.runId, nodeId))
  if (!pane || (paneId && pane.paneId !== paneId)) throw new HttpError(404, '当前没有活跃的交互终端')
  if (response.destroyed) return

  let closed = false
  let timer: ReturnType<typeof setInterval> | undefined
  const send = (event: NodeTerminalStreamEvent) => {
    if (closed || response.destroyed) return
    response.write(`data: ${JSON.stringify(event, sanitizeJsonReplacer)}\n\n`)
  }
  const cleanup = () => {
    if (closed) return
    closed = true
    clearInterval(timer)
    pane.subscribers.delete(send)
    connections.delete(close)
  }
  const close = () => { cleanup(); response.end() }
  response.once('close', cleanup)
  response.once('error', cleanup)
  connections.add(close)
  pane.subscribers.add(send)

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  response.flushHeaders()
  send({ type: 'snapshot', terminal: paneView(pane) })
  timer = setInterval(() => { if (!closed && !response.destroyed) response.write(': keep-alive\n\n') }, 15_000)
  timer.unref()
}

export async function attachNodeTerminalWs(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  paneId: string | undefined,
  ws: WebSocketPeer,
  actor: Actor,
  connections: Set<() => void>,
): Promise<void> {
  const state = await run(stores, runId)
  if (!Object.hasOwn(state.nodes, nodeId)) {
    ws.close(1008, 'node not found')
    return
  }
  const pane = panes.get(keyOf(stores, state.runId, nodeId))
  if (!pane || (paneId && pane.paneId !== paneId)) {
    ws.close(1008, 'terminal not found')
    return
  }

  let closed = false
  const send = (event: NodeTerminalStreamEvent) => {
    if (closed || !ws.open) return
    ws.send(JSON.stringify(event, sanitizeJsonReplacer))
  }
  const pingTimer = setInterval(() => { if (!closed && ws.open) ws.ping() }, 25_000)
  pingTimer.unref()
  const closeConn = () => ws.close(1001, 'server shutting down')
  const cleanup = () => {
    if (closed) return
    closed = true
    clearInterval(pingTimer)
    pane.subscribers.delete(send)
    connections.delete(closeConn)
  }
  connections.add(closeConn)
  pane.subscribers.add(send)
  ws.onClose(cleanup)

  ws.onMessage((raw) => {
    let msg: Record<string, unknown>
    try { msg = JSON.parse(raw) as Record<string, unknown> } catch { return }
    pane.lastActiveAt = Date.now()
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }))
      return
    }
    if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length <= 32_768) {
      try { sendRawInput(pane, msg.data) } catch { return }
      if (typeof msg.promptChoice === 'string' && msg.promptChoice.trim()) {
        if (pane.prompt) {
          pane.prompt = undefined
          broadcast(pane, { type: 'prompt', paneId: pane.paneId, prompt: null })
        }
        void appendActiveAuditEvent(stores, state.runId, nodeId, actor, {
          type: 'terminal.prompt_answered',
          data: { paneId: pane.paneId, choice: msg.promptChoice.trim().slice(0, 120) },
        })
      }
      return
    }
    if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
      sendResize(pane, msg.cols, msg.rows)
      return
    }
    if (msg.type === 'close') {
      terminatePane(pane)
      panes.delete(pane.key)
      ws.close(1000, 'closed')
    }
  })

  send({ type: 'snapshot', terminal: paneView(pane) })
}

export function closeAllNodeTerminals(): void {
  for (const pane of panes.values()) terminatePane(pane)
  panes.clear()
}
