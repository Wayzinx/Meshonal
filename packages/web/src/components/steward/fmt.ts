const pad = (n: number) => String(n).padStart(2, '0')

// 旧设备会话把多次重试的完整响应放进了 error。只替换错误栏，避免回显密钥片段、请求 ID 和服务地址。
export function replyError(error: string | undefined, deviceHarness?: string): string | undefined {
  if (!error || deviceHarness !== 'codex') return error
  if (/\bconcurrency limit exceeded\b/i.test(error)) {
    const code = /\b429\b/.test(error) ? '（429）' : ''
    return `Codex 服务并发已达上限${code}。请等其他请求结束后再继续，重试前先查看已有进度。`
  }
  const unauthorized = /\b401\s+unauthorized\b|\b(?:http(?:\/[\d.]+)?|status(?:\s+code)?)\s*[:=]?\s*401\b/i.test(error)
  if (!unauthorized && !/\binvalid_api_key\b|\b(?:incorrect|invalid)\s+api\s+key\b/i.test(error)) return error
  const code = /\b401\b/.test(error) ? '（401）' : ''
  return `Codex 身份验证失败${code}。请在运行 Codex 的设备上核对 API 密钥是否有效、服务地址是否匹配，再重试。`
}

/** HH:MM；不是今天时前面带月-日。 */
export function hm(ts: string | undefined): string {
  if (!ts) return ''
  const d = new Date(ts)
  const today = new Date().toDateString() === d.toDateString()
  return `${today ? '' : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} `}${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** "等了 5 小时" 这类时长，不带"前"。 */
export function since(ts: string): string {
  const min = Math.max(0, Math.round((Date.now() - Date.parse(ts)) / 60000))
  if (min < 60) return `${min} 分钟`
  const h = Math.round(min / 60)
  return h < 24 ? `${h} 小时` : `${Math.round(h / 24)} 天`
}
