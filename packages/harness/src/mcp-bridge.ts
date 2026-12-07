import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { HarnessRequest } from '@meshonal/core'

export type McpServer = NonNullable<HarnessRequest['mcpServers']>[number]

/**
 * 本机 MCP 中继：在 Hub 进程里监听一个 Unix socket（Windows 是命名管道），逐行收 JSON-RPC，转发到 streamable HTTP 的 MCP 服务。
 * 为什么不让 agent 那边直接连 HTTP：Antigravity 把 stdio MCP 子进程关在沙箱里，TCP 一律 EPERM，Unix socket 放行；
 * 令牌也只留在 Hub 进程里，不进 agent 的环境变量和命令行。
 */
export interface McpRelay {
  /** 中继的临时目录（0700），关掉时整个删掉。 */
  dir: string
  socket: string
  close(): Promise<void>
}

export async function openMcpRelay(server: McpServer): Promise<McpRelay> {
  // macOS 的 socket 路径上限 104 字节，TMPDIR 太长时退回 /tmp
  const base = process.platform !== 'win32' && join(tmpdir(), 'meshonal-mcp-XXXXXX', 'mcp.sock').length > 100 ? '/tmp' : tmpdir()
  const dir = await mkdtemp(join(base, 'meshonal-mcp-'))
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\meshonal-mcp-${randomBytes(12).toString('hex')}` : join(dir, 'mcp.sock')
  const connections = new Set<Socket>()
  const relay = createServer({ allowHalfOpen: true }, connection => {
    connections.add(connection)
    connection.on('close', () => connections.delete(connection))
    connection.on('error', () => connection.destroy())
    let pending = 0, ended = false
    const write = (message: unknown) => { if (connection.writable) connection.write(`${JSON.stringify(message)}\n`) }
    const settle = () => { if (ended && pending === 0) connection.end() }
    const lines = createInterface({ input: connection, crlfDelay: Infinity })
    lines.on('close', () => { ended = true; settle() })
    lines.on('line', line => {
      if (!line.trim()) return
      let message: Record<string, unknown>
      try { message = JSON.parse(line) as Record<string, unknown> }
      catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'MCP 中继收到的不是 JSON' } }); return }
      // 通知（没有 id）照样转发，但不回任何东西
      const request = message.id !== undefined && message.id !== null
      pending++
      forward(server, message).then(
        reply => { if (request) write(reply ?? { jsonrpc: '2.0', id: message.id, result: {} }) },
        (error: Error) => { if (request) write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: `转发到 Meshonal 失败：${error.message}` } }) },
      ).finally(() => { pending--; settle() })
    })
  })
  try {
    await new Promise<void>((resolve, reject) => { relay.once('error', reject); relay.listen(socket, () => { relay.off('error', reject); resolve() }) })
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw new Error(`MCP 中继启动失败：${(error as Error).message}`)
  }
  let closing: Promise<void> | undefined
  return {
    dir, socket,
    close: () => closing ??= (async () => {
      for (const connection of connections) connection.destroy()
      await new Promise<void>(resolve => relay.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    })(),
  }
}

/** 发一条 JSON-RPC 到 streamable HTTP：服务端可能直接回 JSON，也可能回 SSE，SSE 里挑 id 对得上的那条。 */
async function forward(server: McpServer, message: Record<string, unknown>): Promise<unknown> {
  const response = await fetch(server.url, { method: 'POST', body: JSON.stringify(message),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...server.headers } })
  const text = await response.text()
  if (!text.trim()) return undefined
  const bodies = /text\/event-stream/.test(response.headers.get('content-type') ?? '')
    ? text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).filter(Boolean)
    : [text]
  const parsed: Array<Record<string, unknown>> = []
  for (const body of bodies) { try { parsed.push(JSON.parse(body) as Record<string, unknown>) } catch { /* 跳过非 JSON 的 SSE 行 */ } }
  const reply = parsed.find(item => item?.id === message.id && ('result' in item || 'error' in item))
  if (reply) return reply
  // 401 / 403 这类 HTTP 错误回的是 { error: "原因" }，不是 JSON-RPC
  const reason = typeof parsed[0]?.error === 'string' ? parsed[0].error : text.slice(0, 300)
  throw new Error(`HTTP ${response.status}：${reason}`)
}

// agent 那一侧只做管道：stdin → socket → stdout，自己不碰网络
const STDIO_PIPE = `const socket = require('node:net').connect(process.env.MESHONAL_MCP_SOCKET)
process.stdin.pipe(socket)
socket.pipe(process.stdout)
socket.on('error', error => { process.stderr.write('Meshonal MCP 中继连不上：' + error.message + '\\n'); process.exit(1) })
socket.on('close', () => process.exit(0))`

/** ACP session/new 的 stdio 项：ACP 规定 agent 都要支持 stdio 的 MCP，经中继接回 Hub。 */
export function acpStdioMcpServer(name: string, relay: McpRelay): Record<string, unknown> {
  return { name, command: process.execPath, args: ['-e', STDIO_PIPE], env: [{ name: 'MESHONAL_MCP_SOCKET', value: relay.socket }] }
}

/** ACP session/new 的 HTTP 项：agent 声明了 mcpCapabilities.http 时直连。 */
export function acpHttpMcpServer(server: McpServer): Record<string, unknown> {
  return { type: 'http', name: server.name, url: server.url, headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })) }
}

const CLI = (socket: string) => `'use strict'
const SOCKET = ${JSON.stringify(socket)}
function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const socket = require('node:net').connect(SOCKET)
    let buffer = ''
    socket.on('connect', () => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\\n'))
    socket.on('data', chunk => {
      buffer += chunk
      const end = buffer.indexOf('\\n')
      if (end < 0) return
      socket.destroy()
      const reply = JSON.parse(buffer.slice(0, end))
      if (reply.error) reject(new Error(reply.error.message || JSON.stringify(reply.error)))
      else resolve(reply.result)
    })
    socket.on('error', error => reject(new Error('连不上 Meshonal，这条命令只在当前这轮对话里有效：' + error.message)))
    socket.on('close', () => reject(new Error('Meshonal 没有返回结果')))
  })
}
async function stdin() {
  if (process.stdin.isTTY) return ''
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}
async function main() {
  const [command, name, raw] = process.argv.slice(2)
  if (command === 'list') {
    const { tools } = await rpc('tools/list', {})
    for (const tool of tools) console.log('## ' + tool.name + '\\n' + (tool.description || '') + '\\n参数：' + JSON.stringify(tool.inputSchema || {}) + '\\n')
    return
  }
  if (command !== 'call' || !name) {
    console.error('用法：\\n  ' + process.argv[1] + ' list\\n  ' + process.argv[1] + " call <工具名> '<JSON 参数>'（参数也可以从 stdin 传）")
    process.exitCode = 2
    return
  }
  const text = raw !== undefined && raw !== '-' ? raw : await stdin()
  let args
  try { args = text.trim() ? JSON.parse(text) : {} } catch { throw new Error('参数不是合法 JSON：' + text.slice(0, 200)) }
  const result = await rpc('tools/call', { name, arguments: args })
  const output = (result.content || []).map(item => item.type === 'text' ? item.text : JSON.stringify(item)).join('\\n')
  if (result.isError) { console.error(output); process.exitCode = 1 } else console.log(output)
}
main().catch(error => { console.error(String(error && error.message || error)); process.exitCode = 1 })
`

export interface McpCli {
  /** 可执行文件的绝对路径：`<command> list`、`<command> call <工具> '<JSON>'`。 */
  command: string
  close(): Promise<void>
}

/** 接不了 MCP、但能跑命令的 harness：把同一个 MCP 服务包成一条临时命令（只在中继开着时有效）。 */
export async function openMcpCli(server: McpServer): Promise<McpCli> {
  const relay = await openMcpRelay(server)
  try {
    const command = join(relay.dir, 'meshonal-tools')
    // shebang 不能带空格，node 装在带空格的路径下时退回 PATH 里的 node
    const node = /\s/.test(process.execPath) ? '/usr/bin/env node' : process.execPath
    await writeFile(command, `#!${node}\n${CLI(relay.socket)}`, { mode: 0o700 })
    return { command, close: relay.close }
  } catch (error) {
    await relay.close()
    throw error
  }
}
