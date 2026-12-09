import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agent, createEngine, initProject, type HarnessAdapter, type HarnessRequest } from '@meshonal/core'
import { createServer } from './index.js'

function maskTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = randomBytes(4)
  const len = payload.length
  const header = len < 126
    ? Buffer.from([0x81, 0x80 | len])
    : Buffer.from([0x81, 0x80 | 126, (len >> 8) & 0xff, len & 0xff])
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i & 3]!
  return Buffer.concat([header, mask, masked])
}

function parseServerTexts(buf: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = []
  let offset = 0
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset]! & 0x0f
    let len = buf[offset + 1]! & 0x7f
    let headerLen = 2
    if (len === 126) {
      if (offset + 4 > buf.length) break
      len = buf.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (len === 127) {
      if (offset + 10 > buf.length) break
      len = Number(buf.readBigUInt64BE(offset + 2))
      headerLen = 10
    }
    if (offset + headerLen + len > buf.length) break
    if (opcode === 0x01) messages.push(buf.subarray(offset + headerLen, offset + headerLen + len).toString('utf8'))
    offset += headerLen + len
  }
  return { messages, rest: buf.subarray(offset) }
}

it('节点交互式 Web Terminal：PTY + WebSocket 双向通信、菜单提示识别与运行中审计落盘', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-node-terminal-'))
  const stores = await initProject(root)
  await writeFile(join(root, 'meshonal.config.json'), JSON.stringify({
    ...stores.config,
    members: [
      { id: 'dev', name: 'Dev', role: 'member' },
      { id: 'reader', name: 'Reader', role: 'viewer' },
    ],
  }))
  const requirementId = (await stores.workspaces.createRequirement({ title: '交互终端测试' })).id
  const calls: HarnessRequest[] = []
  let releaseRun!: () => void
  const barrier = new Promise<void>(resolve => { releaseRun = resolve })
  const harness: HarnessAdapter = {
    id: 'codex', displayName: 'Codex', capabilities: { resume: true }, available: async () => ({ ok: true }),
    async run(req, emit) {
      calls.push(req)
      emit({ type: 'started', sessionId: 'codex-term-1' })
      await barrier
      return { ok: true, sessionId: 'codex-term-1', finalText: 'done' }
    },
  }
  const engine = createEngine({
    stores, harnesses: { codex: harness }, knowledge: [],
    profiles: { dev: { role: 'dev', title: 'Dev', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'codex' } } },
  })
  const server = await createServer({ projectDir: root, port: 0 })
  const execution = engine.start({
    requirementId,
    workflow: { id: 'wf', title: '测试', version: '1', stages: [], nodes: [agent({ id: 'impl', role: 'dev', title: '实现', prompt: '执行' })] },
  })
  let runId: string | undefined
  try {
    await vi.waitFor(() => expect(calls.length).toBe(1))
    runId = calls[0]!.env!.MESHONAL_RUN_ID!
    const base = `${server.url}/api/runs/${runId}/nodes/impl/session/terminal`

    // 1. viewer 无权启动终端
    const forbidden = await fetch(`${base}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'reader' },
      body: JSON.stringify({ mode: 'shell' }),
    })
    expect(forbidden.status).toBe(403)

    // 2. member 启动 PTY shell
    const started = await fetch(`${base}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({ mode: 'shell', cols: 90, rows: 24 }),
    })
    expect(started.status).toBe(200)
    const pane = await started.json() as { paneId: string; running: boolean; cwd: string; mode: string }
    expect(pane.running).toBe(true)
    expect(pane.mode).toBe('shell')
    expect(pane.cwd).toBe(root)

    // 3. 跨源 WebSocket 握手必须被 403 拒绝
    const parsedUrl = new URL(server.url)
    const badOriginStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: parsedUrl.hostname,
        port: Number(parsedUrl.port),
        path: `/api/runs/${runId}/nodes/impl/session/terminal/ws?paneId=${pane.paneId}&user=dev`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Origin: 'https://evil.example',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      })
      req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      req.on('error', reject)
      req.end()
    })
    expect(badOriginStatus).toBe(403)

    // 4. 合法 WebSocket 附着：收到 snapshot、发送命令、回显输出、识别交互确认菜单并记录 prompt_answered
    const wsEvents: Array<Record<string, unknown>> = []
    let wsBuf: Buffer = Buffer.alloc(0)
    const wsSocket = await new Promise<import('node:stream').Duplex>((resolve, reject) => {
      const req = httpRequest({
        host: parsedUrl.hostname,
        port: Number(parsedUrl.port),
        path: `/api/runs/${runId}/nodes/impl/session/terminal/ws?paneId=${pane.paneId}&user=dev`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      })
      req.on('upgrade', (_res, sock, head) => {
        if (head.length) {
          const parsed = parseServerTexts(head)
          wsBuf = parsed.rest
          for (const raw of parsed.messages) wsEvents.push(JSON.parse(raw))
        }
        resolve(sock)
      })
      req.on('response', (res) => reject(new Error(`unexpected status ${res.statusCode}`)))
      req.on('error', reject)
      req.end()
    })
    wsSocket.on('data', (chunk: Buffer) => {
      wsBuf = Buffer.concat([wsBuf, chunk])
      const parsed = parseServerTexts(wsBuf)
      wsBuf = parsed.rest
      for (const raw of parsed.messages) wsEvents.push(JSON.parse(raw))
    })

    await vi.waitFor(() => expect(wsEvents.some(e => e.type === 'snapshot')).toBe(true))

    wsSocket.write(maskTextFrame(JSON.stringify({ type: 'resize', cols: 110, rows: 30 })))
    wsSocket.write(maskTextFrame(JSON.stringify({ type: 'input', data: 'echo MESHONAL_PTY_OK\r' })))

    await vi.waitFor(() => {
      const combined = wsEvents
        .filter(e => e.type === 'output')
        .map(e => String(e.data ?? ''))
        .join('')
      expect(combined).toContain('MESHONAL_PTY_OK')
    }, { timeout: 5000 })

    // 触发目录信任提示并验证 prompt 事件 + 一键应答写审计
    wsSocket.write(maskTextFrame(JSON.stringify({ type: 'input', data: 'printf "Do you trust the files in this folder?\\n"\r' })))
    await vi.waitFor(() => {
      expect(wsEvents.some(e => e.type === 'prompt' && (e.prompt as { kind?: string } | null)?.kind === 'folder_trust')).toBe(true)
    }, { timeout: 5000 })

    wsSocket.write(maskTextFrame(JSON.stringify({ type: 'input', data: '1\r', promptChoice: '信任并继续' })))
    await vi.waitFor(async () => {
      const evs = await stores.events.read(runId!, { nodeId: 'impl' })
      expect(evs.some(e => e.type === 'terminal.attached')).toBe(true)
      expect(evs.some(e => e.type === 'terminal.prompt_answered')).toBe(true)
    })

    // 5. 关闭终端并完成运行，校验事件哈希链完整
    wsSocket.destroy()
    const closed = await fetch(`${base}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({ paneId: pane.paneId }),
    })
    expect(closed.status).toBe(200)
    expect(await closed.json()).toEqual({ closed: true })

    releaseRun()
    expect((await execution).status).toBe('succeeded')
    expect(await stores.events.verify(runId)).toEqual({ ok: true })
  } finally {
    releaseRun()
    if (runId) await engine.cancel(runId)
    await execution.catch(() => {})
    await server.close()
    await rm(root, { force: true, recursive: true })
  }
}, 20_000)
