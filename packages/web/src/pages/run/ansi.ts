export type AnsiTone = 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'muted' | 'bright'

export interface AnsiSegment {
  text: string
  fg?: AnsiTone
  bold?: boolean
  dim?: boolean
  underline?: boolean
}

export interface AnsiLine {
  segments: AnsiSegment[]
}

interface SgrStyle {
  fg?: AnsiTone
  bold: boolean
  dim: boolean
  underline: boolean
}

interface Cell {
  ch: string
  fg?: AnsiTone
  bold: boolean
  dim: boolean
  underline: boolean
}

const ANSI_FG_MAP: Record<number, AnsiTone> = {
  30: 'muted',
  31: 'red',
  32: 'green',
  33: 'yellow',
  34: 'blue',
  35: 'magenta',
  36: 'cyan',
  37: 'bright',
  90: 'muted',
  91: 'red',
  92: 'green',
  93: 'yellow',
  94: 'blue',
  95: 'magenta',
  96: 'cyan',
  97: 'bright',
}

function applySgr(params: string, style: SgrStyle): void {
  const codes = params === '' ? [0] : params.split(';').map((p) => (p === '' ? 0 : Number.parseInt(p, 10)))
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!
    if (Number.isNaN(code)) continue
    if (code === 0) {
      style.fg = undefined
      style.bold = false
      style.dim = false
      style.underline = false
    } else if (code === 1) style.bold = true
    else if (code === 2) style.dim = true
    else if (code === 4) style.underline = true
    else if (code === 22) { style.bold = false; style.dim = false }
    else if (code === 24) style.underline = false
    else if (code === 39) style.fg = undefined
    else if (code === 38 || code === 48) {
      // 跳过 256 色 (5;n) 或真彩色 (2;r;g;b) 的后续参数
      if (codes[i + 1] === 5) i += 2
      else if (codes[i + 1] === 2) i += 4
    } else if (ANSI_FG_MAP[code]) {
      style.fg = ANSI_FG_MAP[code]
    }
  }
}

/** 将原始 PTY ANSI 文本解析为带语义色与行覆写（\r、清屏、退格）的安全渲染行。 */
export function parseAnsiScreen(raw: string, maxLines = 400): AnsiLine[] {
  const lines: Cell[][] = [[]]
  let row = 0
  let col = 0
  const style: SgrStyle = { bold: false, dim: false, underline: false }

  const ensureLine = (r: number) => {
    while (lines.length <= r) lines.push([])
    return lines[r]!
  }

  let i = 0
  while (i < raw.length) {
    const ch = raw[i]!
    if (ch === '\x1b') {
      const next = raw[i + 1]
      if (next === '[') {
        // CSI sequence: \x1b[ <params> <final>
        let j = i + 2
        while (j < raw.length && !/[@-~]/.test(raw[j]!)) j++
        if (j < raw.length) {
          const params = raw.slice(i + 2, j)
          const final = raw[j]!
          if (final === 'm') {
            applySgr(params, style)
          } else if (final === 'J' && (params === '2' || params === '3')) {
            lines.length = 0
            lines.push([])
            row = 0
            col = 0
          } else if (final === 'K') {
            const line = ensureLine(row)
            if (params === '' || params === '0') line.length = col
            else if (params === '2') { line.length = 0; col = 0 }
          } else if (final === 'H' || final === 'f') {
            if (!params || params === '1;1') { row = 0; col = 0 }
          }
          i = j + 1
          continue
        }
        break
      }
      if (next === ']') {
        // OSC sequence: terminated by BEL (\x07) or ST (\x1b\\)
        let j = i + 2
        while (j < raw.length) {
          if (raw[j] === '\x07') { j += 1; break }
          if (raw[j] === '\x1b' && raw[j + 1] === '\\') { j += 2; break }
          j++
        }
        i = j
        continue
      }
      if (next === '(' || next === ')') {
        i += 3
        continue
      }
      i += 2
      continue
    }

    if (ch === '\r') {
      col = 0
      i++
      continue
    }
    if (ch === '\n') {
      row++
      col = 0
      ensureLine(row)
      i++
      continue
    }
    if (ch === '\b') {
      if (col > 0) col--
      i++
      continue
    }
    if (ch === '\t') {
      const spaces = 4 - (col % 4)
      const line = ensureLine(row)
      for (let s = 0; s < spaces; s++) {
        line[col++] = { ch: ' ', fg: style.fg, bold: style.bold, dim: style.dim, underline: style.underline }
      }
      i++
      continue
    }
    if (ch < ' ' && ch !== '\t') {
      i++
      continue
    }

    const line = ensureLine(row)
    line[col++] = { ch, fg: style.fg, bold: style.bold, dim: style.dim, underline: style.underline }
    i++
  }

  const sliced = lines.length > maxLines ? lines.slice(-maxLines) : lines
  return sliced.map((cells) => {
    const segments: AnsiSegment[] = []
    for (const cell of cells) {
      if (!cell) continue
      const last = segments[segments.length - 1]
      if (
        last
        && last.fg === cell.fg
        && Boolean(last.bold) === cell.bold
        && Boolean(last.dim) === cell.dim
        && Boolean(last.underline) === cell.underline
      ) {
        last.text += cell.ch
      } else {
        segments.push({
          text: cell.ch,
          ...(cell.fg ? { fg: cell.fg } : {}),
          ...(cell.bold ? { bold: true } : {}),
          ...(cell.dim ? { dim: true } : {}),
          ...(cell.underline ? { underline: true } : {}),
        })
      }
    }
    return { segments }
  })
}
