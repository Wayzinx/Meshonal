import { describe, expect, it } from 'vitest'
import { computeGlintFrame, glintDurations } from './typewriter-glint'

describe('TypewriterGlint 打字机同步反光帧计算', () => {
  it('在打字阶段从左向右逐字吐出，高光前沿锁定在最新字符上', () => {
    const text = "正在运行 git log -18 --format='%h %cs %s' main"
    const chars = Array.from(text)
    const { typeMs, tailMs } = glintDurations(chars.length)

    const early = computeGlintFrame(chars, typeMs * 0.15, typeMs, tailMs)
    const mid = computeGlintFrame(chars, typeMs * 0.55, typeMs, tailMs)
    const late = computeGlintFrame(chars, typeMs * 0.92, typeMs, tailMs)

    expect(early.done).toBe(false)
    expect(early.peakPct).toBe(100)
    expect((early.settled + early.beam + early.tip).length).toBeLessThan((mid.settled + mid.beam + mid.tip).length)
    expect((mid.settled + mid.beam + mid.tip).length).toBeLessThan((late.settled + late.beam + late.tip).length)
    expect(text.startsWith(mid.settled + mid.beam + mid.tip)).toBe(true)
    expect(mid.beam.length).toBeGreaterThan(0)
    expect(mid.tip.length).toBe(1)
  })

  it('打字完成后进入高光右缘滑出阶段，最终无缝落定为完整文本', () => {
    const chars = Array.from('正在读取 src/server.ts')
    const { typeMs, tailMs } = glintDurations(chars.length)

    const exiting = computeGlintFrame(chars, typeMs + tailMs * 0.5, typeMs, tailMs)
    expect(exiting.done).toBe(false)
    expect(exiting.tip).toBe('')
    expect(exiting.settled + exiting.beam).toBe('正在读取 src/server.ts')
    expect(exiting.peakPct).toBeGreaterThan(100)
    expect(exiting.peakPct).toBeLessThan(185)

    const done = computeGlintFrame(chars, typeMs + tailMs, typeMs, tailMs)
    expect(done.done).toBe(true)
    expect(done.settled).toBe('正在读取 src/server.ts')
    expect(done.beam).toBe('')
  })
})
