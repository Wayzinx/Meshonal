import { createHash, randomBytes } from 'node:crypto'
import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { decodeFeishuFrame, encodeFeishuFrame, feishuFrameHeader, type FeishuPbFrame } from './feishu-pb.js'
import { feishuOrigin, type FeishuApp } from './feishu-wire.js'

export interface FeishuWsSocket {
  send(data: Buffer): void
  close(): void
  onOpen(handler: () => void): void
  onMessage(handler: (data: Buffer) => void): void
  onClose(handler: (reason?: string) => void): void
  onError(handler: (error: Error) => void): void
}

export interface FeishuWsClientConfig {
  pingIntervalSec: number
  reconnectIntervalSec: number
  reconnectNonceSec: number
}

export interface FeishuWsStatus {
  state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed'
  lastError?: string
  connectedAt?: string
}

export interface FeishuWsAck {
  code: number
  data?: Record<string, unknown>
}

export interface FeishuWsOptions {
  fetcher?: typeof fetch
  createSocket?: (url: string) => FeishuWsSocket
  onPayload: (payload: Record<string, unknown>, headerType: string) => Promise<FeishuWsAck | void> | FeishuWsAck | void
  onError?: (error: Error) => void
}

const DEFAULT_CONFIG: FeishuWsClientConfig = {
  pingIntervalSec: 120,
  reconnectIntervalSec: 5,
  reconnectNonceSec: 5,
}
const MAX_FRAG_BYTES = 256 * 1024
const FRAG_TTL_MS = 5_000
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** 极简 RFC 6455 客户端，兜底 Node 20 未开启全局 WebSocket 的环境，严格零外部依赖。 */
function createNodeRfc6455Socket(rawUrl: string): FeishuWsSocket {
  const url = new URL(rawUrl)
  const secure = url.protocol === 'wss:'
  const port = Number(url.port) || (secure ? 443 : 80)
  const key = randomBytes(16).toString('base64')
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64')
  let openCb: (() => void) | undefined
  let msgCb: ((data: Buffer) => void) | undefined
  let closeCb: ((reason?: string) => void) | undefined
  let errCb: ((error: Error) => void) | undefined
  let upgraded = false
  let closed = false
  let buffer = Buffer.alloc(0)
  let fragChunks: Buffer[] = []

  const socket: Socket = secure
    ? tlsConnect({ host: url.hostname, port, servername: url.hostname, rejectUnauthorized: true })
    : netConnect({ host: url.hostname, port })

  const emitClose = (reason?: string) => {
    if (closed) return
    closed = true
    closeCb?.(reason)
  }

  const sendFrame = (opcode: number, payload: Buffer) => {
    if (closed || socket.destroyed) return
    const mask = randomBytes(4)
    const len = payload.length
    const header = len < 126
      ? Buffer.from([0x80 | opcode, 0x80 | len])
      : len < 65536
        ? Buffer.from([0x80 | opcode, 0x80 | 126, (len >> 8) & 0xff, len & 0xff])
        : (() => {
          const out = Buffer.alloc(10)
          out[0] = 0x80 | opcode
          out[1] = 0x80 | 127
          out.writeBigUInt64BE(BigInt(len), 2)
          return out
        })()
    const masked = Buffer.allocUnsafe(len)
    for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i & 3]!
    socket.write(Buffer.concat([header, mask, masked]))
  }

  socket.once('connect', () => {
    const reqPath = `${url.pathname || '/'}${url.search}`
    const req = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: ${url.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '', '',
    ].join('\r\n')
    socket.write(req)
  })

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    if (!upgraded) {
      const idx = buffer.indexOf('\r\n\r\n')
      if (idx === -1) return
      const head = buffer.subarray(0, idx).toString('utf8')
      buffer = buffer.subarray(idx + 4)
      const acceptMatch = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(head)
      if (!/^HTTP\/1\.1 101\b/i.test(head) || acceptMatch?.[1]?.trim() !== expectedAccept) {
        errCb?.(new Error('飞书 WebSocket 握手失败'))
        socket.destroy()
        return
      }
      upgraded = true
      openCb?.()
    }
    while (buffer.length >= 2) {
      const b0 = buffer[0]!
      const b1 = buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (buffer.length < 4) return
        len = buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buffer.length < 10) return
        len = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }
      const maskLen = masked ? 4 : 0
      if (buffer.length < offset + maskLen + len) return
      const maskKey = masked ? buffer.subarray(offset, offset + 4) : undefined
      let payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + len))
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ maskKey[i & 3]!
      buffer = buffer.subarray(offset + maskLen + len)
      if (opcode === 0x8) {
        sendFrame(0x8, Buffer.alloc(0))
        socket.end()
        emitClose('peer_close')
        return
      }
      if (opcode === 0x9) {
        sendFrame(0xa, payload)
        continue
      }
      if (opcode === 0xa) continue
      if (opcode === 0x1 || opcode === 0x2) fragChunks = [payload]
      else if (opcode === 0x0) fragChunks.push(payload)
      if (fin && fragChunks.length) {
        const merged = fragChunks.length === 1 ? fragChunks[0]! : Buffer.concat(fragChunks)
        fragChunks = []
        msgCb?.(merged)
      }
    }
  })

  socket.on('error', error => { errCb?.(error instanceof Error ? error : new Error(String(error))) })
  socket.on('close', () => emitClose('closed'))

  return {
    send: data => sendFrame(0x2, data),
    close: () => {
      if (!closed) {
        sendFrame(0x8, Buffer.alloc(0))
        socket.destroy()
        emitClose('local_close')
      }
    },
    onOpen: h => { openCb = h },
    onMessage: h => { msgCb = h },
    onClose: h => { closeCb = h },
    onError: h => { errCb = h },
  }
}

function createBuiltinWebSocket(rawUrl: string): FeishuWsSocket {
  const GlobalWs = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket
  if (typeof GlobalWs !== 'function') return createNodeRfc6455Socket(rawUrl)
  const ws = new GlobalWs(rawUrl)
  ws.binaryType = 'arraybuffer'
  return {
    send: data => { if (ws.readyState === GlobalWs.OPEN) ws.send(data) },
    close: () => { try { ws.close() } catch {} },
    onOpen: h => { ws.addEventListener('open', () => h()) },
    onMessage: h => {
      ws.addEventListener('message', event => {
        const data = event.data
        if (data instanceof ArrayBuffer) h(Buffer.from(data))
        else if (Buffer.isBuffer(data)) h(data)
        else if (typeof data === 'string') h(Buffer.from(data, 'utf8'))
      })
    },
    onClose: h => { ws.addEventListener('close', ev => h(ev.reason || String(ev.code))) },
    onError: h => { ws.addEventListener('error', () => h(new Error('飞书 WebSocket 连接异常'))) },
  }
}

export class FeishuWsClient {
  private closed = false
  private socket?: FeishuWsSocket
  private pingTimer?: ReturnType<typeof setInterval>
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private serviceId = 0
  private seq = 1n
  private config: FeishuWsClientConfig = { ...DEFAULT_CONFIG }
  private statusState: FeishuWsStatus = { state: 'idle' }
  private fragments = new Map<string, { sum: number; parts: Map<number, Buffer>; bytes: number; at: number }>()

  constructor(private readonly app: FeishuApp, private readonly options: FeishuWsOptions) {}

  status(): FeishuWsStatus {
    return { ...this.statusState }
  }

  start(): void {
    if (this.closed || this.statusState.state === 'connecting' || this.statusState.state === 'connected') return
    void this.connect()
  }

  close(): void {
    this.closed = true
    this.statusState = { state: 'closed' }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    this.socket?.close()
    this.socket = undefined
    this.fragments.clear()
  }

  private async fetchEndpoint(): Promise<{ url: string; config: FeishuWsClientConfig }> {
    const fetcher = this.options.fetcher ?? fetch
    const endpoint = `${feishuOrigin(this.app.region)}/callback/ws/endpoint`
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', locale: 'zh' },
      body: JSON.stringify({ AppID: this.app.appId, AppSecret: this.app.appSecret }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`获取飞书 WS 端点失败（HTTP ${response.status}）`)
    const data = await response.json() as {
      code?: number
      msg?: string
      data?: {
        URL?: string
        ClientConfig?: { PingInterval?: number; ReconnectInterval?: number; ReconnectNonce?: number }
      }
    }
    if (data.code !== 0 || !data.data?.URL) throw new Error(`飞书 WS 端点响应异常：${data.msg ?? data.code ?? '未知错误'}`)
    const cfg = data.data.ClientConfig
    return {
      url: data.data.URL,
      config: {
        pingIntervalSec: Math.max(10, cfg?.PingInterval ?? DEFAULT_CONFIG.pingIntervalSec),
        reconnectIntervalSec: Math.max(1, cfg?.ReconnectInterval ?? DEFAULT_CONFIG.reconnectIntervalSec),
        reconnectNonceSec: Math.max(0, cfg?.ReconnectNonce ?? DEFAULT_CONFIG.reconnectNonceSec),
      },
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.closed || this.reconnectTimer) return
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined }
    this.statusState = { state: 'reconnecting', lastError: reason }
    const delayMs = this.config.reconnectIntervalSec * 1000 + Math.floor(Math.random() * this.config.reconnectNonceSec * 1000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connect()
    }, delayMs)
    this.reconnectTimer.unref()
  }

  private async connect(): Promise<void> {
    if (this.closed) return
    this.statusState = { state: 'connecting' }
    let targetUrl: string
    try {
      const resolved = await this.fetchEndpoint()
      targetUrl = resolved.url
      this.config = resolved.config
      this.serviceId = Number(new URL(targetUrl).searchParams.get('service_id') ?? 0) || 0
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.options.onError?.(err)
      this.scheduleReconnect(err.message)
      return
    }
    if (this.closed) return
    const ws = (this.options.createSocket ?? createBuiltinWebSocket)(targetUrl)
    this.socket = ws
    ws.onOpen(() => {
      if (this.closed || this.socket !== ws) return
      this.statusState = { state: 'connected', connectedAt: new Date().toISOString() }
      this.startPing(ws)
    })
    ws.onMessage(buf => {
      if (!this.closed && this.socket === ws) void this.handleBinary(ws, buf)
    })
    ws.onError(err => {
      if (this.closed || this.socket !== ws) return
      this.options.onError?.(err)
    })
    ws.onClose(reason => {
      if (this.closed || this.socket !== ws) return
      this.socket = undefined
      this.scheduleReconnect(reason || 'connection_closed')
    })
  }

  private startPing(ws: FeishuWsSocket): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    const sendPing = () => {
      if (this.closed || this.socket !== ws) return
      const frame: FeishuPbFrame = {
        seqId: this.seq++,
        logId: 0n,
        service: this.serviceId,
        method: 0,
        headers: [{ key: 'type', value: 'ping' }],
      }
      ws.send(encodeFeishuFrame(frame))
    }
    sendPing()
    this.pingTimer = setInterval(sendPing, this.config.pingIntervalSec * 1000)
    this.pingTimer.unref()
  }

  private assemblePayload(frame: FeishuPbFrame): Buffer | undefined {
    const raw = frame.payload
    if (!raw?.length) return undefined
    const sum = Number(feishuFrameHeader(frame, 'sum') ?? '1')
    const seq = Number(feishuFrameHeader(frame, 'seq') ?? '0')
    const msgId = feishuFrameHeader(frame, 'message_id')
    if (!Number.isSafeInteger(sum) || sum <= 1 || !msgId) return raw
    const now = Date.now()
    for (const [key, item] of this.fragments) if (now - item.at > FRAG_TTL_MS) this.fragments.delete(key)
    let entry = this.fragments.get(msgId)
    if (!entry) {
      entry = { sum, parts: new Map(), bytes: 0, at: now }
      this.fragments.set(msgId, entry)
    }
    if (!entry.parts.has(seq)) {
      entry.bytes += raw.length
      if (entry.bytes > MAX_FRAG_BYTES) {
        this.fragments.delete(msgId)
        return undefined
      }
      entry.parts.set(seq, raw)
    }
    if (entry.parts.size < entry.sum) return undefined
    this.fragments.delete(msgId)
    const ordered: Buffer[] = []
    for (let i = 0; i < entry.sum; i++) {
      const part = entry.parts.get(i)
      if (!part) return undefined
      ordered.push(part)
    }
    return Buffer.concat(ordered)
  }

  private async handleBinary(ws: FeishuWsSocket, raw: Buffer): Promise<void> {
    let frame: FeishuPbFrame
    try { frame = decodeFeishuFrame(raw) } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const type = feishuFrameHeader(frame, 'type') ?? ''
    if (frame.method === 0) {
      // Pong 帧允许服务端动态刷新 PingInterval
      if (type === 'pong' && frame.payload?.length) {
        try {
          const cfg = JSON.parse(frame.payload.toString('utf8')) as { PingInterval?: number; ReconnectInterval?: number }
          if (typeof cfg.PingInterval === 'number' && cfg.PingInterval >= 10 && cfg.PingInterval !== this.config.pingIntervalSec) {
            this.config.pingIntervalSec = cfg.PingInterval
            this.startPing(ws)
          }
          if (typeof cfg.ReconnectInterval === 'number' && cfg.ReconnectInterval >= 1) {
            this.config.reconnectIntervalSec = cfg.ReconnectInterval
          }
        } catch {}
      }
      return
    }
    if (frame.method !== 1) return
    const payloadBuf = this.assemblePayload(frame)
    if (!payloadBuf) return
    const started = Date.now()
    let ack: FeishuWsAck = { code: 200 }
    try {
      const parsed = JSON.parse(payloadBuf.toString('utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result = await this.options.onPayload(parsed as Record<string, unknown>, type)
        if (result) ack = result
      }
    } catch (error) {
      ack = { code: 500 }
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
    }
    const responseBody = JSON.stringify({
      code: ack.code,
      ...(ack.data ? { data: Buffer.from(JSON.stringify(ack.data), 'utf8').toString('base64') } : {}),
    })
    const ackFrame: FeishuPbFrame = {
      ...frame,
      headers: [...frame.headers, { key: 'biz_rt', value: String(Date.now() - started) }],
      payload: Buffer.from(responseBody, 'utf8'),
    }
    ws.send(encodeFeishuFrame(ackFrame))
  }
}
