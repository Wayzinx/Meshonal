/**
 * 零依赖标准 ISO/IEC 18004 QR Code 编码器（Byte 模式，纠错等级 M，支持 V1–V13，上限 331 UTF-8 字节）。
 * 供 CLI 终端渲染与 Web SVG 渲染共用，保证手机系统相机与 App 扫码器可直接识别。
 */

interface VersionSpec {
  version: number
  ecPerBlock: number
  g1Count: number
  g1Data: number
  g2Count: number
  g2Data: number
  align: number[]
}

const VERSIONS: VersionSpec[] = [
  { version: 1, ecPerBlock: 10, g1Count: 1, g1Data: 16, g2Count: 0, g2Data: 0, align: [] },
  { version: 2, ecPerBlock: 16, g1Count: 1, g1Data: 28, g2Count: 0, g2Data: 0, align: [6, 18] },
  { version: 3, ecPerBlock: 26, g1Count: 1, g1Data: 44, g2Count: 0, g2Data: 0, align: [6, 22] },
  { version: 4, ecPerBlock: 18, g1Count: 2, g1Data: 32, g2Count: 0, g2Data: 0, align: [6, 26] },
  { version: 5, ecPerBlock: 24, g1Count: 2, g1Data: 43, g2Count: 0, g2Data: 0, align: [6, 30] },
  { version: 6, ecPerBlock: 16, g1Count: 4, g1Data: 27, g2Count: 0, g2Data: 0, align: [6, 34] },
  { version: 7, ecPerBlock: 18, g1Count: 4, g1Data: 31, g2Count: 0, g2Data: 0, align: [6, 22, 38] },
  { version: 8, ecPerBlock: 22, g1Count: 2, g1Data: 38, g2Count: 2, g2Data: 39, align: [6, 24, 42] },
  { version: 9, ecPerBlock: 22, g1Count: 3, g1Data: 36, g2Count: 2, g2Data: 37, align: [6, 26, 46] },
  { version: 10, ecPerBlock: 26, g1Count: 4, g1Data: 43, g2Count: 1, g2Data: 44, align: [6, 28, 50] },
  { version: 11, ecPerBlock: 30, g1Count: 1, g1Data: 50, g2Count: 4, g2Data: 51, align: [6, 30, 54] },
  { version: 12, ecPerBlock: 22, g1Count: 6, g1Data: 36, g2Count: 2, g2Data: 37, align: [6, 32, 58] },
  { version: 13, ecPerBlock: 22, g1Count: 8, g1Data: 37, g2Count: 1, g2Data: 38, align: [6, 34, 62] },
]

// GF(256) 查表，本原多项式 0x11d
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x >= 256) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!
}

const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!)

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecCount: number, gen: Uint8Array): Uint8Array {
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!
    for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1]!
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor)
    }
  }
  return rem
}

function pickVersion(byteLength: number): VersionSpec {
  for (const spec of VERSIONS) {
    const totalData = spec.g1Count * spec.g1Data + spec.g2Count * spec.g2Data
    const headerBits = 4 + (spec.version <= 9 ? 8 : 16)
    const maxBytes = Math.floor((totalData * 8 - headerBits) / 8)
    if (byteLength <= maxBytes) return spec
  }
  throw new Error('二维码内容过长（超过 331 字节），请缩短 Hub 地址')
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalData = spec.g1Count * spec.g1Data + spec.g2Count * spec.g2Data
  const bits: number[] = []
  const pushBits = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  pushBits(0b0100, 4) // Byte 模式
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)
  const capBits = totalData * 8
  for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const data = new Uint8Array(totalData)
  let offset = 0
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!
    data[offset++] = b
  }
  for (let pad = 0; offset < totalData; pad++) data[offset++] = pad % 2 === 0 ? 0xec : 0x11

  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  const gen = rsGenerator(spec.ecPerBlock)
  let pos = 0
  for (let i = 0; i < spec.g1Count; i++) {
    const block = data.slice(pos, pos + spec.g1Data)
    pos += spec.g1Data
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock, gen))
  }
  for (let i = 0; i < spec.g2Count; i++) {
    const block = data.slice(pos, pos + spec.g2Data)
    pos += spec.g2Data
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock, gen))
  }

  const maxDataLen = Math.max(spec.g1Data, spec.g2Data)
  const total = totalData + (spec.g1Count + spec.g2Count) * spec.ecPerBlock
  const out = new Uint8Array(total)
  let outIdx = 0
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) if (i < block.length) out[outIdx++] = block[i]!
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) out[outIdx++] = block[i]!
  }
  return out
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function formatBitsM(mask: number): number {
  // 纠错等级 M 的 2 位指示码为 00
  const data = mask & 0b111
  let rem = data << 10
  for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10)
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version: number): number {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12)
  return (version << 12) | rem
}

function penaltyScore(grid: boolean[][]): number {
  const n = grid.length
  let score = 0
  // N1: 行列同色连续 >= 5
  for (let r = 0; r < n; r++) {
    let runColor = grid[r]![0]!, runLen = 1
    for (let c = 1; c < n; c++) {
      if (grid[r]![c] === runColor) runLen++
      else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = grid[r]![c]!
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  for (let c = 0; c < n; c++) {
    let runColor = grid[0]![c]!, runLen = 1
    for (let r = 1; r < n; r++) {
      if (grid[r]![c] === runColor) runLen++
      else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = grid[r]![c]!
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  // N2: 2x2 同色块
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r]![c]!
      if (v === grid[r]![c + 1] && v === grid[r + 1]![c] && v === grid[r + 1]![c + 1]) score += 3
    }
  }
  // N3: 类似定位符的 1:1:3:1:1 序列
  const checkLine = (get: (i: number) => boolean) => {
    for (let i = 0; i <= n - 11; i++) {
      const a = get(i) && !get(i + 1) && get(i + 2) && get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6)
        && !get(i + 7) && !get(i + 8) && !get(i + 9) && !get(i + 10)
      const b = !get(i) && !get(i + 1) && !get(i + 2) && !get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6)
        && get(i + 7) && get(i + 8) && !get(i + 9) && get(i + 10)
      if (a || b) score += 40
    }
  }
  for (let r = 0; r < n; r++) checkLine(c => grid[r]![c]!)
  for (let c = 0; c < n; c++) checkLine(r => grid[r]![c]!)
  // N4: 深色占比偏离 50%
  let dark = 0
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (grid[r]![c]) dark++
  const k = Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n))
  score += k * 10
  return score
}

/** 将 UTF-8 字符串编码为标准二维码布尔矩阵（true = 深色模块，不含静区）。 */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = pickVersion(bytes.length)
  const size = 17 + 4 * spec.version
  const codewords = buildCodewords(bytes, spec)

  const base: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    base[r]![c] = dark
    isFunc[r]![c] = true
  }

  // 三个 7x7 定位符 + 1 模块白边
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const outer = dr === -1 || dr === 7 || dc === -1 || dc === 7
        const ring = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunc(top + dr, left + dc, !outer && (ring || center))
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // 校正图形（避开定位符）
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (isFunc[r]![c]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          setFunc(r + dr, c + dc, dark)
        }
      }
    }
  }

  // 时序图形
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // 预留格式信息位 + 固定暗模块
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false)
    setFunc(size - 1 - i, 8, false)
  }
  setFunc(size - 8, 8, true)

  // V7+ 版本信息
  if (spec.version >= 7) {
    const vbits = versionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((vbits >>> i) & 1)
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      setFunc(b, a, dark)
      setFunc(a, b, dark)
    }
  }

  // 写入数据与纠错位流
  let bitIndex = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx
        if (isFunc[r]![c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = Boolean((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1)
          bitIndex++
        }
        base[r]![c] = dark
      }
    }
    upward = !upward
  }

  const applyFormat = (grid: boolean[][], mask: number) => {
    const bits = formatBitsM(mask)
    // 左上
    for (let i = 0; i <= 5; i++) grid[8]![i] = Boolean((bits >>> (14 - i)) & 1)
    grid[8]![7] = Boolean((bits >>> 8) & 1)
    grid[8]![8] = Boolean((bits >>> 7) & 1)
    grid[7]![8] = Boolean((bits >>> 6) & 1)
    for (let i = 0; i <= 5; i++) grid[5 - i]![8] = Boolean((bits >>> (5 - i)) & 1)
    // 左下 + 右上
    for (let i = 0; i < 7; i++) grid[size - 1 - i]![8] = Boolean((bits >>> (14 - i)) & 1)
    for (let i = 0; i < 8; i++) grid[8]![size - 8 + i] = Boolean((bits >>> (7 - i)) & 1)
  }

  let bestGrid: boolean[][] | undefined
  let bestPenalty = Infinity
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) => row.map((cell, c) => (isFunc[r]![c] ? cell : cell !== maskBit(mask, r, c))))
    applyFormat(candidate, mask)
    const penalty = penaltyScore(candidate)
    if (penalty < bestPenalty) {
      bestPenalty = penalty
      bestGrid = candidate
    }
  }
  return bestGrid!
}

/** 转为 SVG <path> 路径数据（含 4 模块静区）。 */
export function qrToSvg(text: string, quiet = 4): { viewBox: number; path: string; size: number } {
  const matrix = encodeQrMatrix(text)
  const size = matrix.length
  const parts: string[] = []
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r]![c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
    }
  }
  return { viewBox: size + quiet * 2, path: parts.join(''), size }
}

/** 转为终端紧凑半块字符二维码（白底黑块反转，深色终端也能直接扫）。 */
export function qrToTerminal(text: string, quiet = 2): string {
  const matrix = encodeQrMatrix(text)
  const n = matrix.length
  const total = n + quiet * 2
  const darkAt = (r: number, c: number) => {
    const mr = r - quiet
    const mc = c - quiet
    if (mr < 0 || mr >= n || mc < 0 || mc >= n) return false
    return matrix[mr]![mc]!
  }
  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c++) {
      const top = darkAt(r, c)
      const bottom = r + 1 < total ? darkAt(r + 1, c) : false
      // 反色：终端通常是深色背景，因此「亮方块 = 白模块、空格 = 黑模块」
      if (!top && !bottom) line += '█'
      else if (!top && bottom) line += '▀'
      else if (top && !bottom) line += '▄'
      else line += ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}
