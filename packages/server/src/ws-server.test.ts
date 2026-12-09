import { createHash, randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { acceptWebSocket } from './ws-server.js'

function maskClientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = randomBytes(4)
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
    header[1] = 0x80 | len
  } else {
    header = Buffer.allocUnsafe(4)
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i & 3]!
  return Buffer.concat([header, mask, masked])
}

function decodeServerFrames(buf: Buffer): Array<{ opcode: number; payload: Buffer }> {
  const frames: Array<{ opcode: number; payload: Buffer }> = []
  let offset = 0
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset]! & 0x0f
    let len = buf[offset + 1]! & 0x7f
    let headerLen = 2
    if (len === 126) {
      if (offset + 4 > buf.length) break
      len = buf.readUInt16BE(offset + 2)
      headerLen = 4
    }
    if (offset + headerLen + len > buf.length) break
    frames.push({ opcode, payload: buf.subarray(offset + headerLen, offset + headerLen + len) })
    offset += headerLen + len
  }
  return frames
}

describe('ws-server', () => {
  it('完成 RFC 6455 握手、支持分片文本帧、Ping/Pong 与优雅关闭', async () => {
    const received: string[] = []
    let closedOnServer = false
    const server = createServer()
    server.on('upgrade', (req, socket, head) => {
      const peer = acceptWebSocket(req, socket, head)
      peer.onMessage((text) => {
        received.push(text)
        peer.send(`echo:${text}`)
      })
      peer.onClose(() => { closedOnServer = true })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    try {
      const key = randomBytes(16).toString('base64')
      const expectedAccept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      const chunks: Buffer[] = []
      const { res, socket } = await new Promise<{ res: import('node:http').IncomingMessage; socket: import('node:stream').Duplex }>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port,
          path: '/ws',
          headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
        })
        req.on('upgrade', (upgradeRes, upgradeSocket, head) => {
          if (head.length) chunks.push(head)
          resolve({ res: upgradeRes, socket: upgradeSocket })
        })
        req.on('error', reject)
        req.end()
      })
      expect(res.statusCode).toBe(101)
      expect(res.headers['sec-websocket-accept']).toBe(expectedAccept)

      socket.on('data', (chunk: Buffer) => chunks.push(chunk))
      // 单帧文本 + 分片文本（两片）+ ping
      socket.write(maskClientFrame(0x01, Buffer.from('hello')))
      socket.write(maskClientFrame(0x01, Buffer.from('part-1-'), false))
      socket.write(maskClientFrame(0x00, Buffer.from('part-2'), true))
      socket.write(maskClientFrame(0x09, Buffer.from('hb')))

      await new Promise(resolve => setTimeout(resolve, 60))
      expect(received).toEqual(['hello', 'part-1-part-2'])
      const frames = decodeServerFrames(Buffer.concat(chunks))
      expect(frames.filter(f => f.opcode === 0x01).map(f => f.payload.toString('utf8'))).toEqual(['echo:hello', 'echo:part-1-part-2'])
      expect(frames.some(f => f.opcode === 0x0a && f.payload.toString('utf8') === 'hb')).toBe(true)

      socket.write(maskClientFrame(0x08, Buffer.from([0x03, 0xe8])))
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(closedOnServer).toBe(true)
      socket.destroy()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
