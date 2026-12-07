/**
 * 手机端配对二维码与 Hub 地址解析（docs/design/47）。
 * 兼容：
 * 1) Deep Link URI：meshonal://pair?hub=https%3A%2F%2F...&code=mp_...&v=1
 * 2) 纯 JSON：{"hub":"...","code":"..."}
 * 3) 手动分开输入的 Hub 地址与配对码
 */

export interface ParsedPairPayload {
  hubUrl: string
  code: string
}

export function normalizeHubUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('请填写 Hub 地址')
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('Hub 地址格式不正确，例如 https://hub.example.com 或 http://192.168.1.10:4870')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Hub 地址仅支持 http:// 或 https://')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Hub 地址不能包含用户名或密码')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Hub 地址不能包含查询参数或片段')
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${pathname}`
}

export function parsePairInput(raw: string): ParsedPairPayload | undefined {
  const text = raw.trim()
  if (!text) return undefined

  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as { hub?: unknown; hubUrl?: unknown; code?: unknown }
      const hub = typeof obj.hub === 'string' ? obj.hub : typeof obj.hubUrl === 'string' ? obj.hubUrl : ''
      const code = typeof obj.code === 'string' ? obj.code.trim() : ''
      if (hub && code) return { hubUrl: normalizeHubUrl(hub), code }
    } catch {
      return undefined
    }
    return undefined
  }

  if (/^meshonal:\/\/pair\b/i.test(text) || /^https?:\/\/.*(?:\?|&)code=mp_/i.test(text)) {
    try {
      const parsed = new URL(text)
      const hub = parsed.searchParams.get('hub') ?? (parsed.protocol.startsWith('http') ? parsed.origin : '')
      const code = parsed.searchParams.get('code')?.trim() ?? ''
      if (hub && code) return { hubUrl: normalizeHubUrl(hub), code }
    } catch {
      return undefined
    }
  }

  return undefined
}

export function isLoopbackHubUrl(hubUrl: string): boolean {
  try {
    const host = new URL(hubUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')
  } catch {
    return false
  }
}
