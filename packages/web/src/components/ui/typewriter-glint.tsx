import { useEffect, useState, type CSSProperties } from 'react'
import { prefersReducedMotion } from '../../lib/motion'

const MAX_TYPED_CHARS = 96
const GLOW_TAIL = 10

export interface GlintFrame {
  settled: string
  beam: string
  tip: string
  tipOpacity: number
  peakPct: number
  done: boolean
}

/**
 * 计算单帧打字机吐字与跟随高光的切片状态（纯函数，便于单测）。
 * - 0 .. typeMs：逐字向右吐出，高光峰值始终锁定在最右侧新出现的字符前沿，身后约 10 字平滑回落到哑光色；
 * - typeMs .. typeMs + tailMs：全部字符已显露，高光峰值平滑滑出右缘并回落至全行哑光色，实现与后续循环扫光的零跳变衔接。
 */
export function computeGlintFrame(chars: string[], elapsedMs: number, typeMs: number, tailMs: number): GlintFrame {
  const len = chars.length
  if (len === 0) return { settled: '', beam: '', tip: '', tipOpacity: 1, peakPct: 100, done: true }
  const typedLen = Math.min(len, MAX_TYPED_CHARS)
  const totalMs = typeMs + tailMs
  if (elapsedMs >= totalMs) {
    return { settled: chars.join(''), beam: '', tip: '', tipOpacity: 1, peakPct: 185, done: true }
  }
  if (elapsedMs < typeMs) {
    const rawT = Math.max(0, Math.min(1, elapsedMs / Math.max(1, typeMs)))
    // 以线性为主、尾段极轻微缓出，保持清晰稳定的打字机吐字节奏（不前快后拖）
    const eased = 0.86 * rawT + 0.14 * (1 - (1 - rawT) * (1 - rawT))
    const head = Math.max(0.15, eased * typedLen)
    const shown = Math.min(typedLen, Math.max(1, Math.ceil(head)))
    const frac = head - Math.floor(head)
    const tipOpacity = shown === 1 && head < 1 ? 0.25 + 0.75 * head : frac === 0 ? 1 : 0.25 + 0.75 * frac
    const beamEnd = Math.max(0, shown - 1)
    const glowStart = Math.max(0, beamEnd - GLOW_TAIL)
    return {
      settled: chars.slice(0, glowStart).join(''),
      beam: chars.slice(glowStart, beamEnd).join(''),
      tip: chars[shown - 1] ?? '',
      tipOpacity: Number(tipOpacity.toFixed(3)),
      peakPct: 100,
      done: false,
    }
  }
  // 收尾滑出：字已全部吐完，高光束顺势从右端滑离，平滑回归全行哑光色
  const exit = Math.max(0, Math.min(1, (elapsedMs - typeMs) / Math.max(1, tailMs)))
  const glowStart = Math.max(0, typedLen - GLOW_TAIL)
  return {
    settled: chars.slice(0, glowStart).join(''),
    beam: chars.slice(glowStart).join(''),
    tip: '',
    tipOpacity: 1,
    peakPct: Number((100 + exit * 85).toFixed(1)),
    done: false,
  }
}

export function glintDurations(charCount: number): { typeMs: number; tailMs: number } {
  const typedLen = Math.min(Math.max(1, charCount), MAX_TYPED_CHARS)
  const typeMs = Math.min(1380, Math.max(360, typedLen * 26))
  const tailMs = 280
  return { typeMs, tailMs }
}

export interface TypewriterGlintProps {
  text: string
  /** 可选触发键：当它或 text 变化时（例如新一次工具调用），从左向右重新播打字机 + 跟随反光。 */
  triggerKey?: string
  /** 是否处于持续进行态：打字机与高光吐完后，若仍在执行则无缝衔接温和循环反光扫过（默认 true）。 */
  active?: boolean
  className?: string
  title?: string
}

/**
 * Codex 风格打字机同步反光显影：
 * 每次 `text` 或 `triggerKey` 变为新的不同调用时，文字从左向右像打字机般平稳吐出，镜面高光紧随最新字符前沿一路向右移动；
 * 吐完后若仍在进行中，无跳变衔接柔和的周期性反光扫过。读屏始终读完整文本；减少动效时直接静止显示全文。
 */
export function TypewriterGlint({ text, triggerKey, active = true, className, title }: TypewriterGlintProps) {
  const reduced = prefersReducedMotion()
  const runKey = `${triggerKey ?? ''}\0${text}`
  const [anim, setAnim] = useState<{ key: string; elapsed: number }>(() => ({
    key: runKey,
    elapsed: reduced ? Number.POSITIVE_INFINITY : 0,
  }))
  // runKey 刚切到新调用的首帧直接从 0ms 渲染，避免在 useEffect 重置前闪烁一帧完整新文案
  const elapsed = reduced ? Number.POSITIVE_INFINITY : anim.key === runKey ? anim.elapsed : 0

  useEffect(() => {
    if (reduced || !text) {
      setAnim({ key: runKey, elapsed: Number.POSITIVE_INFINITY })
      return
    }
    const chars = Array.from(text)
    const { typeMs, tailMs } = glintDurations(chars.length)
    const totalMs = typeMs + tailMs
    setAnim({ key: runKey, elapsed: 0 })

    let raf = 0
    let start = performance.now()
    let pausedAt: number | null = document.hidden ? start : null

    const onVis = () => {
      const now = performance.now()
      if (document.hidden) {
        if (pausedAt === null) pausedAt = now
      } else if (pausedAt !== null) {
        start += now - pausedAt
        pausedAt = null
      }
    }
    document.addEventListener('visibilitychange', onVis)

    const step = (now: number) => {
      if (pausedAt === null) {
        const dt = now - start
        if (dt >= totalMs) {
          setAnim({ key: runKey, elapsed: totalMs })
          return
        }
        setAnim({ key: runKey, elapsed: dt })
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)

    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [runKey, text, reduced])

  const cls = `tw-glint${className ? ` ${className}` : ''}`
  if (reduced) {
    return (
      <span className={cls} title={title ?? text}>
        <span className="tw-glint-stage truncate">{text}</span>
      </span>
    )
  }

  const chars = Array.from(text)
  const { typeMs, tailMs } = glintDurations(chars.length)
  const frame = computeGlintFrame(chars, elapsed, typeMs, tailMs)

  if (frame.done) {
    return (
      <span className={cls} title={title ?? text}>
        <span className={`tw-glint-stage truncate${active ? ' tw-glint-idle shimmer-text' : ''}`}>{text}</span>
      </span>
    )
  }

  return (
    <span className={cls} title={title ?? text}>
      <span className="sr-only">{text}</span>
      <span className="tw-glint-sizer truncate" aria-hidden="true">
        {text}
      </span>
      <span className="tw-glint-stage truncate" aria-hidden="true">
        {frame.settled && <span className="tw-settled">{frame.settled}</span>}
        {frame.beam && (
          <span className="tw-beam" style={{ '--tw-peak-pos': `${frame.peakPct}%` } as CSSProperties}>
            {frame.beam}
          </span>
        )}
        {frame.tip && (
          <span className="tw-tip" style={{ opacity: frame.tipOpacity }}>
            {frame.tip}
          </span>
        )}
      </span>
    </span>
  )
}
