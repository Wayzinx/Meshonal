export interface FeishuPbHeader {
  key: string
  value: string
}

/** 飞书 WS 长连接二进制帧（对齐官方 pbbp2.Frame proto 定义，零第三方依赖）。 */
export interface FeishuPbFrame {
  seqId: bigint
  logId: bigint
  service: number
  method: number // 0 = CONTROL (ping/pong), 1 = DATA (event/card)
  headers: FeishuPbHeader[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Buffer
  logIdNew?: string
}

function encodeVarint(value: bigint): Buffer {
  let n = value < 0n ? BigInt.asUintN(64, value) : value
  const bytes: number[] = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) byte |= 0x80
    bytes.push(byte)
  } while (n > 0n)
  return Buffer.from(bytes)
}

function decodeVarint(buf: Buffer, offset: number): { value: bigint; next: number } {
  let result = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.length) {
    const byte = buf[pos++]!
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: result, next: pos }
    shift += 7n
    if (shift > 63n) throw new Error('protobuf varint 溢出')
  }
  throw new Error('protobuf varint 截断')
}

function fieldVarint(field: number, value: bigint): Buffer {
  return Buffer.concat([encodeVarint(BigInt((field << 3) | 0)), encodeVarint(value)])
}

function fieldBytes(field: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint(BigInt((field << 3) | 2)), encodeVarint(BigInt(data.length)), data])
}

function encodeHeader(header: FeishuPbHeader): Buffer {
  const parts: Buffer[] = []
  if (header.key) parts.push(fieldBytes(1, Buffer.from(header.key, 'utf8')))
  if (header.value) parts.push(fieldBytes(2, Buffer.from(header.value, 'utf8')))
  return Buffer.concat(parts)
}

function skipField(buf: Buffer, offset: number, wireType: number): number {
  if (wireType === 0) return decodeVarint(buf, offset).next
  if (wireType === 1) return offset + 8
  if (wireType === 2) {
    const { value, next } = decodeVarint(buf, offset)
    return next + Number(value)
  }
  if (wireType === 5) return offset + 4
  throw new Error(`不支持的 protobuf wireType：${wireType}`)
}

function decodeHeader(buf: Buffer): FeishuPbHeader {
  let key = ''
  let value = ''
  let offset = 0
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset)
    offset = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (wire === 2 && (field === 1 || field === 2)) {
      const len = decodeVarint(buf, offset)
      const end = len.next + Number(len.value)
      if (end > buf.length) throw new Error('protobuf Header 长度越界')
      const text = buf.subarray(len.next, end).toString('utf8')
      if (field === 1) key = text
      else value = text
      offset = end
    } else {
      offset = skipField(buf, offset, wire)
    }
  }
  return { key, value }
}

export function encodeFeishuFrame(frame: FeishuPbFrame): Buffer {
  const parts: Buffer[] = [
    fieldVarint(1, frame.seqId),
    fieldVarint(2, frame.logId),
    fieldVarint(3, BigInt(frame.service)),
    fieldVarint(4, BigInt(frame.method)),
  ]
  for (const header of frame.headers) parts.push(fieldBytes(5, encodeHeader(header)))
  if (frame.payloadEncoding) parts.push(fieldBytes(6, Buffer.from(frame.payloadEncoding, 'utf8')))
  if (frame.payloadType) parts.push(fieldBytes(7, Buffer.from(frame.payloadType, 'utf8')))
  if (frame.payload?.length) parts.push(fieldBytes(8, frame.payload))
  if (frame.logIdNew) parts.push(fieldBytes(9, Buffer.from(frame.logIdNew, 'utf8')))
  return Buffer.concat(parts)
}

export function decodeFeishuFrame(buf: Buffer): FeishuPbFrame {
  const frame: FeishuPbFrame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] }
  let offset = 0
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset)
    offset = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (wire === 0 && (field === 1 || field === 2 || field === 3 || field === 4)) {
      const val = decodeVarint(buf, offset)
      offset = val.next
      if (field === 1) frame.seqId = val.value
      else if (field === 2) frame.logId = val.value
      else if (field === 3) frame.service = Number(BigInt.asIntN(32, val.value))
      else frame.method = Number(BigInt.asIntN(32, val.value))
    } else if (wire === 2 && (field === 5 || field === 6 || field === 7 || field === 8 || field === 9)) {
      const len = decodeVarint(buf, offset)
      const end = len.next + Number(len.value)
      if (end > buf.length) throw new Error('protobuf Frame 长度越界')
      const slice = buf.subarray(len.next, end)
      if (field === 5) frame.headers.push(decodeHeader(slice))
      else if (field === 6) frame.payloadEncoding = slice.toString('utf8')
      else if (field === 7) frame.payloadType = slice.toString('utf8')
      else if (field === 8) frame.payload = Buffer.from(slice)
      else frame.logIdNew = slice.toString('utf8')
      offset = end
    } else {
      offset = skipField(buf, offset, wire)
    }
  }
  return frame
}

export function feishuFrameHeader(frame: FeishuPbFrame, key: string): string | undefined {
  return frame.headers.find(item => item.key === key)?.value
}
