import { describe, expect, it } from 'vitest'
import { encodeQrMatrix, qrToSvg, qrToTerminal } from './qr.js'

describe('ISO/IEC 18004 QR encoder', () => {
  it('生成正确尺寸与定位符（V1 与 V7+）', () => {
    const small = encodeQrMatrix('hello')
    expect(small.length).toBe(21)
    // 左上定位符中心 3x3 全黑，外圈白边全白
    expect(small[3]![3]).toBe(true)
    expect(small[0]![0]).toBe(true)
    expect(small[0]![7]).toBe(false)
    expect(small[7]![0]).toBe(false)
    // 固定暗模块 (4*v+9, 8) = (13, 8)
    expect(small[13]![8]).toBe(true)

    // 较长的配对 URI 自动升级到 V7+（>=45x45）
    const uri = 'meshonal://pair?hub=https%3A%2F%2Fmeshonal-hub.tail12345.ts.net%3A4870&code=mp_abcdefghijklmnopqrstuvwxyz123456&v=1'
    const large = encodeQrMatrix(uri)
    expect(large.length).toBeGreaterThanOrEqual(45)
    expect(large[large.length - 8]![8]).toBe(true)
  })

  it('输出 SVG 路径与终端半块图', () => {
    const svg = qrToSvg('meshonal://pair?hub=http%3A%2F%2F192.168.1.9%3A4870&code=mp_abc123&v=1')
    expect(svg.viewBox).toBe(svg.size + 8)
    expect(svg.path.startsWith('M4,4h1v1h-1z')).toBe(true)

    const term = qrToTerminal('meshonal://pair?hub=http%3A%2F%2F192.168.1.9%3A4870&code=mp_abc123&v=1')
    expect(term).toContain('█')
    expect(term.split('\n').length).toBeGreaterThan(10)
  })
})
