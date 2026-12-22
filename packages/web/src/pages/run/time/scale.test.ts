import { describe, expect, it } from 'vitest'
import { createAxisMapper, labelledTicks, type IdleGapRange } from './scale'

const gap = (start: number, end: number): IdleGapRange => ({ start, end, durationMs: end - start, reason: 'human_wait' })
const HOUR = 3_600_000

describe('labelledTicks', () => {
  it('刻度文字挨得太近时隔一个标一个', () => {
    const mapper = createAxisMapper([0, 100])
    // 100px 宽、每个标签 15px：相邻刻度差 10px，放不下
    expect(labelledTicks([10, 20, 30, 40, 50], mapper, 100, 15)).toEqual([10, 30, 50])
  })
  it('会压到压缩槽的刻度不标，离得远的照标', () => {
    const mapper = createAxisMapper([0, 10 * HOUR], [gap(4 * HOUR, 8 * HOUR)], true)
    const slot = mapper.gaps[0]!
    const beside = mapper.fromPct(slot.leftPct - 1)
    const far = mapper.fromPct(slot.leftPct - 20)
    expect(labelledTicks([far, beside], mapper, 1000, 80)).toEqual([far])
  })
})
