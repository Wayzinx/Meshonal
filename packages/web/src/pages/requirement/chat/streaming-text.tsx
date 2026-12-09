import { Fragment, useEffect, useMemo, useState } from 'react'
import type { RoomMember } from '@meshonal/core'

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
// 25ms 一拍 × 8 拍 = 200ms，大于尾部片段 160ms 的渐显时长，并入稳定前缀时已完全落定无闪烁
const TAIL_CHUNKS = 8

/** 把 @成员 标成提及；未知的 @xxx 原样保留。 */
export function MentionText({ text, members }: { text: string; members?: RoomMember[] }) {
  const parts = text.split(/(@[\w-]+)/g)
  return (
    <>
      {parts.map((p, i) => {
        const id = p.startsWith('@') ? p.slice(1) : undefined
        const m = id ? members?.find((x) => x.id === id) : undefined
        if (!m) return <Fragment key={i}>{p}</Fragment>
        return (
          <span key={i} className={`chat-mention who-${m.kind}`} title={m.role ? `${m.name} · ${m.role}` : m.name}>
            {p}
          </span>
        )
      })}
    </>
  )
}

/**
 * Lead / Agent 回复逐字流出：按拍子分批吐字，总时长封顶，长消息不会拖很久。
 * 尾部新流出片段以纯透明度柔和渐显（无位移抖动），读屏只读完整文本，减少动效时直接显示全文。
 */
export function StreamingText({ text, members, onDone }: { text: string; members?: RoomMember[]; onDone?: () => void }) {
  const chars = useMemo(() => [...text], [text])
  const step = Math.max(1, Math.ceil(chars.length / 128))
  const [n, setN] = useState(() => (reducedMotion() ? chars.length : 0))
  useEffect(() => {
    if (n >= chars.length) {
      onDone?.()
      return
    }
    // 约 40 字 / 秒，最长 3.2 秒流完
    const t = setTimeout(() => setN((x) => Math.min(chars.length, x + step)), 25)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n, chars.length, step])
  const done = n >= chars.length
  if (done) return <MentionText text={text} members={members} />
  const chunkCount = Math.ceil(n / step)
  const firstTail = Math.max(0, chunkCount - TAIL_CHUNKS)
  const settledEnd = firstTail * step
  return (
    <>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {settledEnd > 0 && chars.slice(0, settledEnd).join('')}
        {Array.from({ length: chunkCount - firstTail }, (_, idx) => {
          const c = firstTail + idx
          return (
            <span key={c} className="chat-stream-chunk">
              {chars.slice(c * step, Math.min(n, (c + 1) * step)).join('')}
            </span>
          )
        })}
        <span className="chat-caret" />
      </span>
    </>
  )
}
