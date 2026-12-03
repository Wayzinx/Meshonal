import type { BridgeConfig, ProviderProtocol } from '@meshonal/core'
import type { BridgeRequest, StreamEvent } from './wire.js'

export interface BridgeMiddlewareContext {
  routeId: string
  providerId: string
  model: string
  accept: ProviderProtocol
  upstream: ProviderProtocol
}

export interface BridgeMiddleware {
  id: string
  failClosed?: boolean
  onRequest?(req: BridgeRequest, ctx: BridgeMiddlewareContext): BridgeRequest | { reject: { status: number; message: string } }
  /** 返回单个事件、多个拆分事件，或 null 吞掉；抛出 LoopAbortError 可中止失控流。 */
  onEvent?(event: StreamEvent, ctx: BridgeMiddlewareContext): StreamEvent | StreamEvent[] | null
  flush?(): StreamEvent[]
}

export class LoopAbortError extends Error {
  constructor(readonly repeatedChars: number) {
    super(`检测到上游模型陷入重复推理循环（累计重复 ${repeatedChars} 字符），已主动中止`)
    this.name = 'LoopAbortError'
  }
}

/**
 * 提取正文中内嵌的 `<think>...</think>` 块为标准 `{ type: 'thinking' }` 事件，
 * 支持标签跨多个 SSE chunk 切分。
 */
export function createThinkTagsMiddleware(): BridgeMiddleware {
  let inThink = false
  let pending = ''
  const OPEN = '<think>'
  const CLOSE = '</think>'

  const emitChunk = (buf: string, final: boolean): StreamEvent[] => {
    const out: StreamEvent[] = []
    let data = pending + buf
    pending = ''

    while (data.length > 0) {
      const tag = inThink ? CLOSE : OPEN
      const idx = data.indexOf(tag)
      if (idx !== -1) {
        const before = data.slice(0, idx)
        if (before) out.push({ type: inThink ? 'thinking' : 'text', text: before })
        inThink = !inThink
        data = data.slice(idx + tag.length)
        continue
      }
      if (!final) {
        // 保留尾部可能匹配 tag 前缀的片段
        const maxKeep = tag.length - 1
        let keep = 0
        for (let k = Math.min(maxKeep, data.length); k > 0; k--) {
          if (tag.startsWith(data.slice(-k))) {
            keep = k
            break
          }
        }
        if (keep > 0) {
          pending = data.slice(-keep)
          data = data.slice(0, -keep)
        }
      }
      if (data) out.push({ type: inThink ? 'thinking' : 'text', text: data })
      break
    }
    return out
  }

  return {
    id: 'think-tags',
    onEvent(event) {
      if (event.type !== 'text') return event
      return emitChunk(event.text, false)
    },
    flush() {
      return pending ? emitChunk('', true) : []
    },
  }
}

/**
 * 推理循环截断守卫（docs/design/38 §3.3）：
 * 当流式正文或思考内容连续重复同一 48–200 字符片段达到阈值且累计长度超限时，主动中止流防止烧光预算。
 */
export function createReasoningLoopGuardMiddleware(opts: { minChunkChars?: number; repeatThreshold?: number; minTotalChars?: number } = {}): BridgeMiddleware {
  const minChunk = Math.max(24, opts.minChunkChars ?? 48)
  const repeatThreshold = Math.max(3, opts.repeatThreshold ?? 6)
  const minTotalChars = Math.max(400, opts.minTotalChars ?? 1600)
  let windowBuf = ''
  let totalChars = 0

  return {
    id: 'reasoning-loop-guard',
    failClosed: true,
    onEvent(event) {
      if (event.type !== 'text' && event.type !== 'thinking') return event
      totalChars += event.text.length
      windowBuf = (windowBuf + event.text).slice(-4096)
      if (totalChars < minTotalChars || windowBuf.length < minChunk * repeatThreshold) return event

      // 检查尾部是否由长度 L in [minChunk..180] 的相同子串连续重复 repeatThreshold 次组成
      const maxL = Math.min(180, Math.floor(windowBuf.length / repeatThreshold))
      for (let len = minChunk; len <= maxL; len++) {
        const unit = windowBuf.slice(-len)
        if (!unit.trim()) continue
        let count = 1
        let pos = windowBuf.length - len * 2
        while (pos >= 0 && windowBuf.slice(pos, pos + len) === unit) {
          count++
          if (count >= repeatThreshold) throw new LoopAbortError(len * count)
          pos -= len
        }
      }
      return event
    },
  }
}

export function createParamOverrideMiddleware(overrides: Record<string, unknown>): BridgeMiddleware {
  return {
    id: 'param-override',
    onRequest(req) {
      const nextOptions = { ...req.options }
      for (const [k, v] of Object.entries(overrides)) {
        if (v === null) delete nextOptions[k]
        else nextOptions[k] = v
      }
      return { ...req, options: nextOptions }
    },
  }
}

export function buildBridgeMiddlewares(config?: BridgeConfig['middlewares']): BridgeMiddleware[] {
  if (!config) return []
  const list: BridgeMiddleware[] = []
  if (config.paramOverride && Object.keys(config.paramOverride).length) {
    list.push(createParamOverrideMiddleware(config.paramOverride))
  }
  if (config.thinkTags) list.push(createThinkTagsMiddleware())
  if (config.reasoningLoopGuard) {
    list.push(createReasoningLoopGuardMiddleware(typeof config.reasoningLoopGuard === 'object' ? config.reasoningLoopGuard : {}))
  }
  return list
}
