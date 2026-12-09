import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 1024 * 1024

export interface WebSocketPeer {
  readonly open: boolean
  send(text: string): void
  ping(): void
  close(code?: number, reason?: string): void
  onMessage(fn: (text: string) => void): void
  onClose(fn: () => void): void
}

export function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (!socket.destroyed && socket.writable) {
    const body = Buffer.from(message, 'utf8')
    socket.end(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n${message}`,
    )
    return
  }
  socket.destroy()
}

export function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

/** 零依赖 RFC 6455 WebSocket 服务端握手与帧编解码（供交互终端流使用）。 */
export function acceptWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer): WebSocketPeer {
  const upgrade = request.headers.upgrade?.toLowerCase()
  const key = request.headers['sec-websocket-key']
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
    rejectUpgrade(socket, 400, 'Bad WebSocket Upgrade')
    throw new Error('非法的 WebSocket 握手请求')
  }
  const accept = createHash('sha1').update(key.trim() + WS_MAGIC).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') socket.setNoDelay(true)

  let isOpen = true
  let buffer: Buffer = Buffer.alloc(0)
  let fragmented: Buffer[] | null = null
  const messageHandlers = new Set<(text: string) => void>()
  const closeHandlers = new Set<() => void>()

  const notifyClose = () => {
    if (!isOpen) return
    isOpen = false
    for (const fn of closeHandlers) {
      try { fn() } catch { /* 清理回调互不影响 */ }
    }
    closeHandlers.clear()
    messageHandlers.clear()
  }

  const writeFrame = (opcode: number, payload: Buffer) => {
    if (!isOpen || socket.destroyed || !socket.writable) return
    socket.write(encodeServerFrame(opcode, payload))
  }

  const close = (code = 1000, reason = '') => {
    if (!isOpen) {
      if (!socket.destroyed) socket.destroy()
      return
    }
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120)
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
    payload.writeUInt16BE(code, 0)
    reasonBuf.copy(payload, 2)
    writeFrame(0x08, payload)
    notifyClose()
    socket.end()
    // http.Server 底层 TCP socket 默认 allowHalfOpen=true，关闭帧发完后需确保销毁，避免阻塞 server.close()。
    const timer = setTimeout(() => { if (!socket.destroyed) socket.destroy() }, 50)
    timer.unref()
  }

  const drain = () => {
    while (isOpen && buffer.length >= 2) {
      const b0 = buffer[0]!
      const b1 = buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (!masked) { close(1002, 'client frame must be masked'); return }
      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        const bigLen = buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_FRAME_BYTES)) { close(1009, 'message too big'); return }
        payloadLen = Number(bigLen)
        offset = 10
      }
      if (payloadLen > MAX_FRAME_BYTES) { close(1009, 'message too big'); return }
      const total = offset + 4 + payloadLen
      if (buffer.length < total) return
      const mask = buffer.subarray(offset, offset + 4)
      const payload = Buffer.allocUnsafe(payloadLen)
      for (let i = 0; i < payloadLen; i++) payload[i] = buffer[offset + 4 + i]! ^ mask[i & 3]!
      buffer = buffer.subarray(total)

      if (opcode === 0x08) {
        writeFrame(0x08, payload.subarray(0, 2))
        notifyClose()
        socket.end()
        const timer = setTimeout(() => { if (!socket.destroyed) socket.destroy() }, 50)
        timer.unref()
        return
      }
      if (opcode === 0x09) {
        writeFrame(0x0a, payload)
        continue
      }
      if (opcode === 0x0a) continue
      if (opcode === 0x01 || opcode === 0x00) {
        if (opcode === 0x01) {
          if (fin) {
            const text = payload.toString('utf8')
            for (const fn of messageHandlers) { try { fn(text) } catch { /* 单条处理异常不断开连接 */ } }
          } else {
            fragmented = [payload]
          }
        } else if (fragmented) {
          fragmented.push(payload)
          const sum = fragmented.reduce((acc, chunk) => acc + chunk.length, 0)
          if (sum > MAX_FRAME_BYTES) { close(1009, 'message too big'); return }
          if (fin) {
            const text = Buffer.concat(fragmented).toString('utf8')
            fragmented = null
            for (const fn of messageHandlers) { try { fn(text) } catch { /* 单条处理异常不断开连接 */ } }
          }
        }
      }
    }
  }

  const onData = (chunk: Buffer) => {
    if (!isOpen || !chunk.length) return
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    drain()
  }

  socket.on('data', onData)
  socket.once('close', notifyClose)
  socket.once('end', () => { notifyClose(); if (!socket.destroyed) socket.destroy() })
  socket.once('error', () => { notifyClose(); if (!socket.destroyed) socket.destroy() })
  if (head.length) onData(head)

  return {
    get open() { return isOpen },
    send(text: string) { writeFrame(0x01, Buffer.from(text, 'utf8')) },
    ping() { writeFrame(0x09, Buffer.alloc(0)) },
    close,
    onMessage(fn) { messageHandlers.add(fn) },
    onClose(fn) {
      if (!isOpen) fn()
      else closeHandlers.add(fn)
    },
  }
}
