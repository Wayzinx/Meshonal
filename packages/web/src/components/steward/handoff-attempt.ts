import { ApiRequestError } from '../../api/response'
import { createRequestId } from './handoff'

export interface HandoffAttempt {
  key: string
  payload: string
  storage?: string
}

// 回执丢失后，刷新同一标签页并原样重试也应取回同一结果。浏览器只暂存指纹和随机编号。
export async function prepareAttempt(scope: string[], payload: string, previous?: HandoffAttempt): Promise<HandoffAttempt> {
  if (previous?.payload === payload) return previous
  const key = createRequestId()
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([scope, payload])))
    const storage = 'meshonal.handoff.attempt:' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    const existing = sessionStorage.getItem(storage)
    if (existing && /^[a-zA-Z0-9_-]{16,100}$/.test(existing)) return { storage, payload, key: existing }
    sessionStorage.setItem(storage, key)
    return { storage, payload, key }
  } catch {
    // 局域网 HTTP 或禁止存储的浏览器仍能在当前对话框内重试。
    return { key, payload }
  }
}

export function finishAttempt(request?: HandoffAttempt) {
  try {
    if (request?.storage && sessionStorage.getItem(request.storage) === request.key) sessionStorage.removeItem(request.storage)
  } catch { /* 用户禁用了存储 */ }
}

export function handoffFailure(error: unknown, request?: HandoffAttempt) {
  const message = error instanceof Error ? error.message : '提交失败'
  if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500 && ![408, 409].includes(error.status)) {
    finishAttempt(request)
    return { message }
  }
  return { request, message: message + '。请先核对历史记录。原样重试会复用请求编号，修改内容将发起新的交接。' }
}
