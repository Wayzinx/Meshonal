/**
 * 服务端出口 UTF-16 孤立代理对清洗（docs/design/39 §3.5）：
 * 脏网页、CDP 抓取结果或异常日志可能含未配对的高/低代理项（0xD800–0xDFFF）；
 * 直接 JSON.stringify 会生成非法代理转义，导致 Anthropic 等上游 API 返回 400 崩溃会话。
 */
export function sanitizeLoneSurrogates(input: string): string {
  if (!input) return input
  let changed = false
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i]! + input[i + 1]!
        i++
      } else {
        out += '\uFFFD'
        changed = true
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD'
      changed = true
    } else {
      out += input[i]!
    }
  }
  return changed ? out : input
}

/** 传给 JSON.stringify(payload, sanitizeJsonReplacer)，在编码阶段单点清洗全部字符串。 */
export function sanitizeJsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : value
}

export function safeJsonStringify(value: unknown, space?: number): string {
  return JSON.stringify(value, sanitizeJsonReplacer, space)
}
