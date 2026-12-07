/**
 * 移动端 SSE 实时流客户端（docs/design/47）：
 * - React Native（iOS / Android）环境下优先使用 XMLHttpRequest.onprogress 实现逐帧流式接收；
 * - Node / 测试或无 XHR 环境自动回落到 fetch ReadableStream；
 * - 断线指数退避重连；401/403 停止并回调 onAuthError，404 等永久错误停止；
 * - 服务端每次连接都会重放整个会话，不支持 Last-Event-ID 续传，所以这里不记游标。
 */

export function parseSse(buffer: string): { data: string[]; rest: string } {
  // 块尾的 CR 可能和下一块开头的 LF 属于同一个换行。
  const trailingCr = buffer.endsWith('\r') ? '\r' : ''
  const text = (trailingCr ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, '\n')
  const data: string[] = []
  let start = 0
  for (let i = text.indexOf('\n\n'); i >= 0; i = text.indexOf('\n\n', start)) {
    const block = text.slice(start, i)
    start = i + 2
    const lines = block.split('\n').filter((line) => line.startsWith('data:'))
    if (lines.length) {
      data.push(lines.map((line) => line.slice(5).replace(/^ /, '')).join('\n'))
    }
  }
  return { data, rest: text.slice(start) + trailingCr }
}

export interface SseOptions<T> {
  url: string
  headers: Record<string, string>
  onEvent: (event: T) => void
  onStatus?: (status: 'connecting' | 'open' | 'reconnecting' | 'closed') => void
  onAuthError?: (status: number) => void
  /** 仅测试注入用：强制使用 fetch 流而非 XHR。 */
  forceFetch?: boolean
  baseRetryMs?: number
  maxRetryMs?: number
}

export function openSseStream<T>(options: SseOptions<T>): () => void {
  const baseRetryMs = options.baseRetryMs ?? 1500
  const maxRetryMs = options.maxRetryMs ?? 15000
  let closed = false
  let attempt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let activeAbort: (() => void) | undefined

  const emitChunk = (raw: string) => {
    let parsed: T
    try {
      parsed = JSON.parse(raw) as T
    } catch {
      return
    }
    // 收到事件才算连上：200 后立刻断开的流不能把退避清零，否则会每 1.5 秒重连一次
    attempt = 0
    options.onEvent(parsed)
  }

  const scheduleReconnect = () => {
    if (closed) return
    attempt++
    const delay = Math.min(maxRetryMs, baseRetryMs * Math.pow(1.6, Math.min(attempt - 1, 6)))
    options.onStatus?.('reconnecting')
    timer = setTimeout(() => {
      if (!closed) connect()
    }, delay)
  }

  const connectViaXhr = () => {
    const xhr = new XMLHttpRequest()
    let seen = 0
    let buf = ''
    let settled = false
    const finish = (shouldRetry: boolean) => {
      if (settled || closed) return
      settled = true
      if (shouldRetry) scheduleReconnect()
    }

    xhr.open('GET', options.url, true)
    xhr.setRequestHeader('Accept', 'text/event-stream')
    xhr.setRequestHeader('Cache-Control', 'no-cache')
    for (const [k, v] of Object.entries(options.headers)) xhr.setRequestHeader(k, v)

    xhr.onreadystatechange = () => {
      if (closed) return
      if (xhr.readyState === XMLHttpRequest.HEADERS_RECEIVED) {
        // RN 的 abort() 会把 status 清成 0，必须先取出来
        const status = xhr.status
        if (status === 401 || status === 403) {
          settled = true
          xhr.abort()
          options.onStatus?.('closed')
          options.onAuthError?.(status)
          return
        }
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          settled = true
          xhr.abort()
          options.onStatus?.('closed')
          return
        }
        if (status >= 200 && status < 300) options.onStatus?.('open')
      }
      if (xhr.readyState === XMLHttpRequest.DONE) {
        finish(true)
      }
    }

    xhr.onprogress = () => {
      if (closed || xhr.status < 200 || xhr.status >= 300) return
      const next = xhr.responseText.slice(seen)
      seen = xhr.responseText.length
      if (!next) return
      const parsed = parseSse(buf + next)
      buf = parsed.rest
      for (const item of parsed.data) emitChunk(item)
    }

    xhr.onerror = () => finish(true)
    xhr.ontimeout = () => finish(true)
    xhr.send()

    activeAbort = () => {
      settled = true
      xhr.abort()
    }
  }

  const connectViaFetch = async () => {
    const ctrl = new AbortController()
    activeAbort = () => ctrl.abort()
    let permanent = false
    try {
      const res = await fetch(options.url, {
        headers: { accept: 'text/event-stream', ...options.headers },
        signal: ctrl.signal,
        cache: 'no-store',
      })
      if (res.status === 401 || res.status === 403) {
        permanent = true
        options.onStatus?.('closed')
        options.onAuthError?.(res.status)
        return
      }
      if (!res.ok || !res.body) {
        permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
        if (permanent) options.onStatus?.('closed')
        throw new Error(`SSE HTTP ${res.status}`)
      }
      options.onStatus?.('open')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done || closed) break
        const chunk = decoder.decode(value, { stream: true })
        const parsed = parseSse(buf + chunk)
        buf = parsed.rest
        for (const item of parsed.data) emitChunk(item)
      }
    } catch {
      // 网络断开或主动取消，下方按状态决定是否重连
    }
    if (!closed && !permanent) scheduleReconnect()
  }

  const connect = () => {
    if (closed) return
    options.onStatus?.(attempt === 0 ? 'connecting' : 'reconnecting')
    if (!options.forceFetch && typeof XMLHttpRequest !== 'undefined') {
      connectViaXhr()
    } else {
      void connectViaFetch()
    }
  }

  connect()
  return () => {
    closed = true
    if (timer) clearTimeout(timer)
    activeAbort?.()
    options.onStatus?.('closed')
  }
}
