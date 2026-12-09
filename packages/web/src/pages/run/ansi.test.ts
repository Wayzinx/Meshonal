import { describe, expect, it } from 'vitest'
import { parseAnsiScreen } from './ansi'

describe('parseAnsiScreen', () => {
  it('解析 ANSI 颜色、加粗与重置序列并过滤 OSC/私有模式噪声', () => {
    const raw = '\x1b]0;zsh\x07\x1b[?2004h\x1b[1;32mPASS\x1b[0m \x1b[31m1 failed\x1b[0m'
    const lines = parseAnsiScreen(raw)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.segments).toEqual([
      { text: 'PASS', fg: 'green', bold: true },
      { text: ' ' },
      { text: '1 failed', fg: 'red' },
    ])
  })

  it('支持回车覆写进度行与清屏序列', () => {
    const raw = 'old screen\r\n\x1b[2Jloading 10%\rloading 100%\r\ndone'
    const lines = parseAnsiScreen(raw)
    expect(lines.map((l) => l.segments.map((s) => s.text).join(''))).toEqual([
      'loading 100%',
      'done',
    ])
  })
})
