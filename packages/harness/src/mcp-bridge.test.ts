import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { acpHttpMcpServer, acpStdioMcpServer, openMcpCli, openMcpRelay, type McpRelay } from './mcp-bridge.js'

const run = promisify(execFile)
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })

/** 假的 streamable HTTP MCP 服务：记下收到的方法和认证头，sse=true 时用 SSE 回。 */
async function mcpServer(options: { sse?: boolean; status?: number } = {}) {
  const seen: Array<{ method: string; authorization?: string }> = []
  const server: Server = createServer(async (request: IncomingMessage, response) => {
    // 本机的端口探测工具会对新开的端口发 GET /，不是 JSON-RPC
    if (request.method === 'GET') { response.writeHead(404).end(); return }
    let body = ''
    for await (const chunk of request) body += chunk
    const message = JSON.parse(body)
    seen.push({ method: message.method, authorization: request.headers.authorization })
    if (options.status) { response.writeHead(options.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '令牌已过期' })); return }
    if (message.id === undefined) { response.writeHead(202).end(); return }
    const result = message.method === 'tools/list' ? { tools: [{ name: 'echo', description: '原样返回', inputSchema: { type: 'object' } }] }
      : message.method === 'tools/call' ? message.params.name === 'echo'
        ? { content: [{ type: 'text', text: JSON.stringify(message.params.arguments) }] }
        : { isError: true, content: [{ type: 'text', text: `没有 ${message.params.name}` }] }
      : { ok: true }
    const reply = JSON.stringify({ jsonrpc: '2.0', id: message.id, result })
    if (options.sse) response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${reply}\n\n`)
    else response.writeHead(200, { 'content-type': 'application/json' }).end(reply)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise(resolve => server.close(resolve)))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, seen }
}

async function relay(options?: Parameters<typeof mcpServer>[0]) {
  const http = await mcpServer(options)
  const opened = await openMcpRelay({ name: 'meshonal', url: http.url, headers: { Authorization: 'Bearer secret' } })
  cleanup.push(opened.close)
  return { ...http, relay: opened }
}

/** 连上中继，逐行发，收齐 n 条回复。 */
async function talk(target: McpRelay, lines: string[], replies: number) {
  const socket = connect(target.socket)
  const received: unknown[] = []
  const done = new Promise<void>(resolve => createInterface({ input: socket }).on('line', line => {
    received.push(JSON.parse(line))
    if (received.length === replies) resolve()
  }))
  for (const line of lines) socket.write(`${line}\n`)
  if (replies) await done
  socket.end()
  return received
}

it.each([false, true])('中继把每行 JSON-RPC 带上认证头转发，JSON 和 SSE 回复都认（SSE=%s）；通知不回', async sse => {
  const f = await relay({ sse })
  const replies = await talk(f.relay, [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'echo', arguments: { x: 1 } } }),
  ], 2)
  expect(replies).toEqual(expect.arrayContaining([
    { jsonrpc: '2.0', id: 1, result: { ok: true } },
    { jsonrpc: '2.0', id: 'b', result: { content: [{ type: 'text', text: '{"x":1}' }] } },
  ]))
  expect(f.seen).toEqual(expect.arrayContaining(['initialize', 'notifications/initialized', 'tools/call'].map(method => ({ method, authorization: 'Bearer secret' }))))
})

it('HTTP 报错和坏行都回成 JSON-RPC 错误，带上原因', async () => {
  const f = await relay({ status: 401 })
  const replies = await talk(f.relay, ['不是 json', JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })], 2)
  expect(replies).toEqual(expect.arrayContaining([
    { jsonrpc: '2.0', id: null, error: { code: -32700, message: expect.stringContaining('不是 JSON') } },
    { jsonrpc: '2.0', id: 7, error: { code: -32603, message: expect.stringContaining('HTTP 401：令牌已过期') } },
  ]))
})

it('ACP stdio 项：agent 起的子进程只做管道，经中继回到 HTTP；令牌不进它的环境', async () => {
  const f = await relay()
  const spec = acpStdioMcpServer('meshonal', f.relay) as { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  expect(spec).toMatchObject({ name: 'meshonal', command: process.execPath })
  expect(JSON.stringify(spec)).not.toContain('secret')
  const child = spawn(spec.command, spec.args, { env: Object.fromEntries(spec.env.map(item => [item.name, item.value])), stdio: ['pipe', 'pipe', 'inherit'] })
  const reply = new Promise(resolve => createInterface({ input: child.stdout }).once('line', line => resolve(JSON.parse(line))))
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
  expect(await reply).toMatchObject({ id: 1, result: { tools: [{ name: 'echo' }] } })
  const exited = new Promise(resolve => child.once('exit', resolve))
  child.stdin.end()
  expect(await exited).toBe(0)
})

it('ACP HTTP 项：认证头写成 name/value 数组', () => {
  expect(acpHttpMcpServer({ name: 'meshonal', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer t' } }))
    .toEqual({ type: 'http', name: 'meshonal', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] })
})

it('命令行：list、call（参数走 argv 或 stdin）、工具报错非零退出；关掉后命令和 socket 都不在了', async () => {
  const http = await mcpServer()
  const cli = await openMcpCli({ name: 'meshonal', url: http.url, headers: { Authorization: 'Bearer secret' } })
  cleanup.push(cli.close)
  expect((await run(cli.command, ['list'])).stdout).toContain('## echo\n原样返回\n参数：{"type":"object"}')
  expect((await run(cli.command, ['call', 'echo', '{"a":"它\'s"}'])).stdout.trim()).toBe('{"a":"它\'s"}')
  const piped = run(cli.command, ['call', 'echo'])
  piped.child.stdin!.end('{"from":"stdin"}')
  expect((await piped).stdout.trim()).toBe('{"from":"stdin"}')
  await expect(run(cli.command, ['call', 'nope', '{}'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('没有 nope') })
  await expect(run(cli.command, ['call', 'echo', '{坏'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('不是合法 JSON') })
  await expect(run(cli.command, [])).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('用法') })
  expect(http.seen.every(item => item.authorization === 'Bearer secret')).toBe(true)
  await cli.close()
  expect(existsSync(cli.command)).toBe(false)
})
