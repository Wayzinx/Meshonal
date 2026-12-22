import { useEffect, useRef, useState } from 'react'
import { prefersReducedMotion } from '../../lib/motion'

/** 单个正在渐显扫光的前沿微片段（一旦创建即不可变，保证 React key 稳定无闪烁）。 */
export interface RevealChunk {
  id: number
  start: number
  end: number
  at: number
}

export interface SmoothStreamState {
  /** 当前展示的文本（已做流式 Markdown 语法稳定化）。 */
  text: string
  /** 已向用户揭露到的规范化目标下标。 */
  shown: number
  /** 仍在 320ms 扫光渐显窗口内的前沿片段列表（已按 start 升序）。 */
  chunks: RevealChunk[]
  /** 仍有未吐完字符或前沿扫光尚未落定。 */
  revealing: boolean
  /** 正在主动推进文字（用于隐藏生硬光标，让前沿扫光成为唯一视觉引导）。 */
  sweeping: boolean
}

/** 单个前沿片段的光学扫光渐显时长与安全回收窗口（比 CSS 520ms 略宽，回收进稳定前缀时已完全落定无跳变）。 */
export const GLINT_TTL_MS = 560
const CHUNK_INTERVAL_MS = 38
const MAX_RIBBON_LIVE = 28
const MAX_RIBBON_FINISH = 44

/** 统一换行为 LF，确保下标与 Markdown 渲染器 1:1 对齐。 */
export function normalizeStreamText(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : text
}

/** 计算两个字符串的公共前缀长度，用于识别正文被 reset 替换而非追加。 */
export function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length)
  let i = 0
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++
  // 不切在代理对中间
  if (i > 0 && i < max) {
    const code = a.charCodeAt(i)
    if (code >= 0xdc00 && code <= 0xdfff) i--
  }
  return i
}

/**
 * 计算单帧平滑推进后的浮点位置：
 * - 流式进行中：以更宽裕流畅的基线速度（~145 字/秒起）按短词组接力铺开，不再逐字卡顿；
 * - 流已结束（finishing）：更快顺滑收尾，并对超长文本封顶在 ~1.2 秒内全部扫出。
 */
export function advanceRevealPos(current: number, target: number, dtMs: number, finishing: boolean): number {
  const backlog = target - current
  if (backlog <= 0) return target
  const dt = Math.max(0, Math.min(dtMs, 50)) / 1000
  const cps = finishing
    ? Math.max(220, Math.min(Math.max(2400, backlog / 0.95), 220 + backlog * 4.5))
    : Math.max(145, Math.min(1200, 135 + backlog * 4.2))
  const next = current + cps * dt
  return target - next <= 0.5 ? target : Math.min(target, next)
}

/**
 * 计算本次光学扫光片段的结束位置：
 * - 单段尽量停在换行处（保持水平遮罩沿单行从左向右自然扫过，换行后从下一行左侧顺滑接力）；
 * - 避免切在英文单词 / 标识符、代理对、`**`、行首 Markdown 标记、链接 URL 或 `[n]` 引用中间。
 */
export function snapMarkdownBoundary(target: string, from: number, rawTo: number, maxSpan?: number): number {
  const len = target.length
  const capped = maxSpan ? Math.min(rawTo, from + maxSpan) : rawTo
  let to = Math.min(len, Math.max(from, capped))
  if (to <= from) return to

  // 0. 优先按单行切分：当前片段内若跨了换行，先在本行换行后停住，让下一帧从新行左缘起扫（超长积压不强制单行以防拖慢）
  const nl = target.indexOf('\n', from)
  if (nl >= from && nl < to - 1) {
    // 跳过紧随的连续空行
    let afterNl = nl + 1
    while (afterNl < len && target[afterNl] === '\n') afterNl++
    to = afterNl
  }

  if (to >= len) return len

  // 1. 不拆 UTF-16 代理对（emoji 等）
  const c = target.charCodeAt(to)
  if (c >= 0xdc00 && c <= 0xdfff && to + 1 <= len) to += 1

  // 1.5 不在短英文单词 / 标识符中间硬切（如 execute-tests），顺带扫完整个词
  if (to > from && to < len && /[A-Za-z0-9_-]/.test(target[to - 1]!) && /[A-Za-z0-9_-]/.test(target[to]!)) {
    let w = to
    const limit = Math.min(len, to + 16)
    while (w < limit && /[A-Za-z0-9_-]/.test(target[w]!)) w++
    if (w < limit || w === len) to = w
  }

  // 2. 不停在 ** 两个星号中间
  if (to > 0 && to < len && target[to - 1] === '*' && target[to] === '*') to += 1

  // 3. 行首 Markdown 块前缀（### / - / 1. / > ）一次性越过，避免先闪出裸 # 或 -
  const lineStart = target.lastIndexOf('\n', to - 1) + 1
  const linePrefix = target.slice(lineStart, to)
  if (/^(?:#{1,4}|[-*+]|\d+\.?|>)\s*$/.test(linePrefix)) {
    const lineEnd = target.indexOf('\n', lineStart)
    const fullLine = target.slice(lineStart, lineEnd < 0 ? len : lineEnd)
    const marker = /^(?:#{1,4}\s+|[-*+]\s+|\d+\.\s+|>\s?)/.exec(fullLine)
    if (marker && lineStart + marker[0].length > to) {
      to = Math.min(len, lineStart + marker[0].length)
    }
  }

  // 4. 链接 [文字](url) 到达 ]( 后直接越过整段 (url)，避免长 URL 逐字闪现后又折叠消失
  const lineEnd = target.indexOf('\n', lineStart)
  const effectiveLineEnd = lineEnd < 0 ? len : lineEnd
  const lineUpTo = target.slice(lineStart, to)
  const linkOpen = /\[[^\]\n]+\]\([^)\n]*$/.exec(lineUpTo)
  if (linkOpen) {
    const closeParen = target.indexOf(')', to)
    if (closeParen >= to && closeParen < effectiveLineEnd) {
      to = closeParen + 1
    }
  } else if (to < effectiveLineEnd && target[to - 1] === ']' && target[to] === '(') {
    const closeParen = target.indexOf(')', to + 1)
    if (closeParen > to && closeParen < effectiveLineEnd) {
      to = closeParen + 1
    }
  }

  // 5. 数字引用 [12] 不停在半截 [1 上
  const citeOpen = /\[\d*$/.exec(target.slice(lineStart, to))
  if (citeOpen) {
    const rest = target.slice(to, effectiveLineEnd)
    const citeClose = /^\d*\]/.exec(rest)
    if (citeClose && (citeOpen[0].length > 1 || citeClose[0].length > 1)) {
      to += citeClose[0].length
    }
  }

  // 再次确保未拆代理对
  if (to < len) {
    const nextCode = target.charCodeAt(to)
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) to += 1
  }
  return to
}

/**
 * 补全流式截断处尚未闭合的行内 `code` 或 **bold**，仅追加在末尾（不偏移任何已有字符索引）。
 */
export function stabilizePartialMarkdown(partial: string, full: string): string {
  if (!partial || partial.length >= full.length) return partial
  const fenceMatches = partial.match(/^```/gm)
  if (fenceMatches && fenceMatches.length % 2 === 1) return partial

  const lineStart = partial.lastIndexOf('\n') + 1
  const lastLine = partial.slice(lineStart)
  const fullLineEnd = full.indexOf('\n', partial.length)
  const remaining = full.slice(partial.length, fullLineEnd < 0 ? full.length : fullLineEnd)
  if (!remaining) return partial

  let suffix = ''
  const ticks = (lastLine.match(/`/g) ?? []).length
  if (ticks % 2 === 1) {
    if (remaining.includes('`')) suffix += '`'
    return partial + suffix
  }
  // 去掉完整行内代码后再统计 **，防止代码里的 ** 干扰
  const outsideCode = lastLine.replace(/`[^`]*`/g, '')
  const bolds = (outsideCode.match(/\*\*/g) ?? []).length
  if (bolds % 2 === 1 && remaining.includes('**')) {
    suffix += '**'
  }
  return suffix ? partial + suffix : partial
}

export interface UseSmoothStreamOptions {
  /** 规范化后的目标文本。 */
  text: string
  /** 消息唯一标识（换消息时重置内部光标）。 */
  id: string
  /** 服务端流是否仍在进行。 */
  live: boolean
  /** 新产生的消息（非首屏历史）：允许从 0 开始渐进扫光；历史消息直接显示全文。 */
  animateFromStart: boolean
  /** 立即落定全文（例如出错 / 手动停止）。 */
  snapNow?: boolean
}

/**
 * Codex 风格平滑吐字与前沿光学扫光状态机：
 * - 历史消息首帧直接全文落定，零额外 DOM；
 * - 实时/新到回复通过 rAF 自适应吐字，并以不可变微片段记录近 360ms 的前沿扫光范围；
 * - 标签页切后台或系统开启减少动效时立即对齐全文，不积压陈旧动画。
 */
export function useSmoothStream({ text, id, live, animateFromStart, snapNow }: UseSmoothStreamOptions): SmoothStreamState {
  const target = normalizeStreamText(text)
  const reduced = prefersReducedMotion()

  const stateRef = useRef<{
    id: string
    prevTarget: string
    everActive: boolean
    floatPos: number
    shown: number
    chunks: RevealChunk[]
    nextChunkId: number
    lastEmitAt: number
  }>({
    id,
    prevTarget: target,
    everActive: live || animateFromStart,
    floatPos: reduced || Boolean(snapNow) || (!live && !animateFromStart) ? target.length : animateFromStart ? 0 : target.length,
    shown: reduced || Boolean(snapNow) || (!live && !animateFromStart) ? target.length : animateFromStart ? 0 : target.length,
    chunks: [],
    nextChunkId: 1,
    lastEmitAt: 0,
  })

  const [, setRenderTick] = useState(0)
  const bump = () => setRenderTick((n) => n + 1)

  // 同步处理 id 变化、立即落定或文本被 reset 替换，避免首帧闪一下旧内容或全文
  const cur = stateRef.current
  if (cur.id !== id) {
    const everActive = live || animateFromStart
    const instant = reduced || Boolean(snapNow) || !everActive
    const start = instant ? target.length : animateFromStart ? 0 : target.length
    cur.id = id
    cur.everActive = everActive
    cur.prevTarget = target
    cur.floatPos = start
    cur.shown = start
    cur.chunks = []
    cur.lastEmitAt = 0
  } else {
    if (live || animateFromStart) cur.everActive = true
    const instant = reduced || Boolean(snapNow) || !cur.everActive
    if (instant) {
      cur.prevTarget = target
      cur.floatPos = target.length
      cur.shown = target.length
      cur.chunks = []
    } else if (target !== cur.prevTarget) {
      if (!target.startsWith(cur.prevTarget)) {
        const prefix = commonPrefixLength(cur.prevTarget, target)
        cur.shown = Math.min(cur.shown, prefix)
        cur.floatPos = Math.min(cur.floatPos, cur.shown)
        cur.chunks = cur.chunks.filter((c) => c.end <= cur.shown)
      }
      cur.prevTarget = target
    }
  }
  const immediate = reduced || Boolean(snapNow) || !cur.everActive

  const targetRef = useRef(target)
  targetRef.current = target
  const liveRef = useRef(live)
  liveRef.current = live

  const needsAnimation = !immediate && (cur.shown < target.length || cur.chunks.length > 0)

  useEffect(() => {
    if (!needsAnimation) return

    let raf = 0
    let settleTimer: ReturnType<typeof setTimeout> | undefined
    let lastFrameAt = performance.now()

    const snapAll = () => {
      const st = stateRef.current
      st.floatPos = targetRef.current.length
      st.shown = targetRef.current.length
      st.chunks = []
      bump()
    }

    const onVis = () => {
      if (document.hidden) {
        cancelAnimationFrame(raf)
        clearTimeout(settleTimer)
        snapAll()
      }
    }
    document.addEventListener('visibilitychange', onVis)

    const tick = (now: number) => {
      const st = stateRef.current
      const full = targetRef.current
      const dt = Math.max(0, now - lastFrameAt)
      lastFrameAt = now

      if (document.hidden) {
        snapAll()
        return
      }

      let changed = false

      // 1. 回收已完全落定的前沿片段
      if (st.chunks.length > 0) {
        const before = st.chunks.length
        while (st.chunks.length > 0 && now - st.chunks[0]!.at >= GLINT_TTL_MS) {
          st.chunks.shift()
        }
        if (st.chunks.length !== before) changed = true
      }

      // 2. 推进未揭露正文（按短词组 / 单行柔光片段接力，不按单字硬切）
      if (st.shown < full.length) {
        const finishing = !liveRef.current
        const backlog = full.length - st.shown
        st.floatPos = advanceRevealPos(st.floatPos, full.length, dt, finishing)
        const due = st.lastEmitAt === 0 || now - st.lastEmitAt >= CHUNK_INTERVAL_MS || st.floatPos >= full.length
        if (due) {
          const rawNext = st.floatPos >= full.length ? full.length : Math.floor(st.floatPos)
          if (rawNext > st.shown) {
            // 超长积压（>1600 字）放宽单片段上限，避免长文拖沓；常规长度限制在单行舒适宽内
            const maxSpan = backlog > 1600 ? Math.ceil(backlog / 16) : finishing ? MAX_RIBBON_FINISH : MAX_RIBBON_LIVE
            const nextShown = snapMarkdownBoundary(full, st.shown, rawNext, maxSpan)
            if (nextShown > st.shown) {
              st.chunks.push({ id: st.nextChunkId++, start: st.shown, end: nextShown, at: now })
              st.shown = nextShown
              // 若因单行截断未追上 floatPos，回正 floatPos 让下一拍平稳从新行左侧起扫
              st.floatPos = Math.min(full.length, Math.max(nextShown, st.floatPos > nextShown + maxSpan ? nextShown : st.floatPos))
              st.lastEmitAt = now
              changed = true
            }
          }
        }
      }

      if (changed) bump()

      if (st.shown < full.length) {
        raf = requestAnimationFrame(tick)
      } else if (st.chunks.length > 0) {
        // 字已全部揭露：无需 60fps 空转，等最后一个前沿片段扫光落定后一次性回收
        const newest = st.chunks[st.chunks.length - 1]!
        const remain = Math.max(16, GLINT_TTL_MS - (now - newest.at) + 16)
        settleTimer = setTimeout(() => {
          const curSt = stateRef.current
          if (curSt.shown >= targetRef.current.length && curSt.chunks.length > 0) {
            curSt.chunks = []
            bump()
          }
        }, remain)
      }
    }

    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(settleTimer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [needsAnimation, id, target.length, live])

  const shown = Math.min(cur.shown, target.length)
  const activeChunks = cur.chunks.filter((c) => c.end <= shown)
  const sweeping = shown < target.length
  const revealing = sweeping || activeChunks.length > 0
  const rawDisplay = shown >= target.length ? target : target.slice(0, shown)
  const display = shown >= target.length ? target : stabilizePartialMarkdown(rawDisplay, target)

  return {
    text: display,
    shown,
    chunks: activeChunks,
    revealing,
    sweeping,
  }
}
