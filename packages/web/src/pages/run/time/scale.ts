/** 时间轴：可见窗口 [t0, t1]（毫秒）到百分比 / 像素的换算，支持长等待空窗压缩投影。 */

export type Window = readonly [number, number]

export interface IdleGapRange {
  start: number
  end: number
  durationMs: number
  reason: 'human_wait' | 'dispatch_wait' | 'idle'
  nodeId?: string
}

export interface AxisMapper {
  compressed: boolean
  gaps: Array<IdleGapRange & { leftPct: number; widthPct: number }>
  toPct(t: number): number
  fromPct(p: number): number
}

export const pct = (t: number, [t0, t1]: Window) => ((t - t0) / Math.max(1, t1 - t0)) * 100

/**
 * 分段线性投影：把 >2 分钟的纯等待/空窗压缩为固定视觉槽位（每个约 5%，总计最多 28%），
 * 让真实的 Agent 执行与工具调用占满 72%–95% 视口宽度，解决 27h 运行被压成 2px 细丝的问题。
 */
export function createAxisMapper(view: Window, rawGaps: IdleGapRange[] = [], compress = false): AxisMapper {
  const [t0, t1] = view
  const span = Math.max(1, t1 - t0)
  const visibleGaps = compress
    ? rawGaps
        .map((g) => ({ ...g, start: Math.max(t0, g.start), end: Math.min(t1, g.end) }))
        .filter((g) => g.end - g.start >= 60_000)
        .sort((a, b) => a.start - b.start)
    : []

  if (!visibleGaps.length) {
    return {
      compressed: false,
      gaps: [],
      toPct: (t) => ((t - t0) / span) * 100,
      fromPct: (p) => t0 + (p / 100) * span,
    }
  }

  const gapTotalMs = visibleGaps.reduce((sum, g) => sum + (g.end - g.start), 0)
  const activeTotalMs = Math.max(1, span - gapTotalMs)
  const gapBudgetPct = Math.min(28, visibleGaps.length * 6)
  const perGapPct = gapBudgetPct / visibleGaps.length
  const activeBudgetPct = 100 - gapBudgetPct

  type Piece = { tStart: number; tEnd: number; pStart: number; pEnd: number; gap?: IdleGapRange }
  const pieces: Piece[] = []
  let cursorT = t0
  let cursorP = 0
  for (const g of visibleGaps) {
    if (g.start > cursorT) {
      const pWidth = ((g.start - cursorT) / activeTotalMs) * activeBudgetPct
      pieces.push({ tStart: cursorT, tEnd: g.start, pStart: cursorP, pEnd: cursorP + pWidth })
      cursorP += pWidth
    }
    pieces.push({ tStart: g.start, tEnd: g.end, pStart: cursorP, pEnd: cursorP + perGapPct, gap: g })
    cursorP += perGapPct
    cursorT = g.end
  }
  if (t1 > cursorT) {
    const pWidth = ((t1 - cursorT) / activeTotalMs) * activeBudgetPct
    pieces.push({ tStart: cursorT, tEnd: t1, pStart: cursorP, pEnd: cursorP + pWidth })
  }

  const mappedGaps = pieces
    .filter((p) => p.gap)
    .map((p) => ({ ...p.gap!, leftPct: p.pStart, widthPct: p.pEnd - p.pStart }))

  const toPct = (t: number): number => {
    if (t <= t0) return ((t - t0) / activeTotalMs) * activeBudgetPct
    if (t >= t1) return 100 + ((t - t1) / activeTotalMs) * activeBudgetPct
    for (const p of pieces) {
      if (t <= p.tEnd) {
        const ratio = (t - p.tStart) / Math.max(1, p.tEnd - p.tStart)
        return p.pStart + ratio * (p.pEnd - p.pStart)
      }
    }
    return 100
  }

  const fromPct = (pctVal: number): number => {
    if (pctVal <= 0) return t0
    if (pctVal >= 100) return t1
    for (const p of pieces) {
      if (pctVal <= p.pEnd) {
        const ratio = (pctVal - p.pStart) / Math.max(0.0001, p.pEnd - p.pStart)
        return p.tStart + ratio * (p.tEnd - p.tStart)
      }
    }
    return t1
  }

  return { compressed: true, gaps: mappedGaps, toPct, fromPct }
}

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000)

/** 刻度间距至少 minPx 像素；返回落在窗口内的整步刻度。 */
export function ticks([t0, t1]: Window, widthPx: number, minPx = 88): { step: number; at: number[] } {
  const span = Math.max(1, t1 - t0)
  const step = STEPS.find((s) => (s / span) * widthPx >= minPx) ?? STEPS[STEPS.length - 1]!
  const off = new Date(t0).getTimezoneOffset() * 60_000
  const first = Math.ceil((t0 - off) / step) * step + off
  const at: number[] = []
  for (let t = first; t <= t1; t += step) at.push(t)
  return { step, at }
}

const p2 = (n: number) => String(n).padStart(2, '0')
export function tickLabel(t: number, step: number, spanMs = 0): string {
  const d = new Date(t)
  const hm = step < 60_000 ? `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` : `${p2(d.getHours())}:${p2(d.getMinutes())}`
  if (spanMs >= 20 * 3600_000) return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${hm}`
  return hm
}

/** 刻度和空窗标签用等宽小字，按字数估宽，不为它量一遍 DOM。 */
export const labelPx = (text: string) => text.length * 7 + 6

/** 标得下的刻度：文字不压在压缩槽上，也不和前一个刻度的文字叠在一起。标不下的只留竖线。 */
export function labelledTicks(at: number[], mapper: AxisMapper, trackPx: number, widthPx: number): number[] {
  const half = (widthPx / 2 / Math.max(1, trackPx)) * 100
  let edge = -Infinity
  return at.filter((t) => {
    const p = mapper.toPct(t)
    if (p - half < edge || mapper.gaps.some((g) => p + half > g.leftPct && p - half < g.leftPct + g.widthPct)) return false
    edge = p + half
    return true
  })
}

/** 缩放到以 at 为中心、跨度乘以 factor 的窗口，限制在 [minSpan, 整体跨度 × 1.2] 内。 */
export function zoomAround([t0, t1]: Window, at: number, factor: number, full: Window, minSpan = 4000): Window {
  const fullSpan = full[1] - full[0]
  const span = Math.min(fullSpan * 1.2, Math.max(minSpan, (t1 - t0) * factor))
  const f = (at - t0) / Math.max(1, t1 - t0)
  return clampPan([at - span * f, at + span * (1 - f)], full)
}

/** 平移时不让窗口完全离开运行区间（两端各留 5%）。 */
export function clampPan([t0, t1]: Window, full: Window): Window {
  const span = t1 - t0
  const pad = (full[1] - full[0]) * 0.05
  const lo = full[0] - pad
  const hi = full[1] + pad
  if (span >= hi - lo) return [lo + (hi - lo - span) / 2, hi - (hi - lo - span) / 2]
  if (t0 < lo) return [lo, lo + span]
  if (t1 > hi) return [hi - span, hi]
  return [t0, t1]
}
