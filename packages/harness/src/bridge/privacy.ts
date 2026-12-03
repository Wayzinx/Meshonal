import { createHmac, randomBytes } from 'node:crypto'
import type { BridgePrivacyConfig, PrivacyAction, PrivacyTestResponse } from '@meshonal/core'

export interface PrivacyFinding {
  kind: string
  action: PrivacyAction
  length: number
  prefix3: string
  placeholder?: string
}

export class PrivacyMaskError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PrivacyMaskError'
  }
}

interface Rule {
  kind: string
  pattern: RegExp
  action?: PrivacyAction
  validate?: (raw: string) => boolean
}

const EXAMPLE_EMAIL_DOMAINS = new Set(['example.com', 'example.org', 'example.net'])

function luhnValid(raw: string): boolean {
  const digits = raw.replace(/\D/g, '')
  if (digits.length < 13 || digits.length > 19) return false
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i])
    if (double) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    double = !double
  }
  return sum % 10 === 0
}

const BUILTIN_RULES: ReadonlyArray<Rule> = [
  { kind: 'PRIVATE_KEY', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: 'GITHUB_TOKEN', pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { kind: 'GITLAB_TOKEN', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'API_KEY', pattern: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g },
  { kind: 'BEARER_TOKEN', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  { kind: 'DB_URL', pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]{4,}@[^\s'"`]+/g },
  {
    kind: 'EMAIL',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    validate: (raw) => {
      const domain = raw.split('@')[1]?.toLowerCase() ?? ''
      return !EXAMPLE_EMAIL_DOMAINS.has(domain) && !domain.endsWith('.test') && !domain.endsWith('.invalid') && !domain.endsWith('.example')
    },
  },
  {
    kind: 'CARD_NUMBER',
    pattern: /\b(?:\d[ -]*?){13,19}\b/g,
    validate: (raw) => luhnValid(raw),
  },
]

const PLACEHOLDER_RE = /\{\{[A-Z][A-Z0-9_]{1,28}_[0-9a-f]{8}\}\}/g
const MAX_PLACEHOLDER_LEN = 48

/**
 * 协议桥双向内存隐私脱敏会话（docs/design/38 §3.1）：
 * - 同一敏感明文在同一会话中永远映射为相同确定性占位符，绝不破坏 Prompt Cache 与 thinking signature；
 * - 映射表纯内存驻留、不落盘；开启后任何初始化或执行异常必须 Fail-Closed 抛出 PrivacyMaskError。
 */
export class PrivacySession {
  private readonly salt: Buffer
  private readonly rawToPlaceholder = new Map<string, string>()
  private readonly placeholderToRaw = new Map<string, string>()
  private readonly neverMask: Set<string>
  private readonly rules: Rule[]

  constructor(private readonly config: BridgePrivacyConfig) {
    this.salt = randomBytes(32)
    this.neverMask = new Set((config.neverMask ?? []).filter(Boolean))
    this.rules = [...BUILTIN_RULES]
    for (const custom of config.customPatterns ?? []) {
      try {
        const compiled = new RegExp(custom.pattern, 'g')
        const kind = custom.label.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24) || 'CUSTOM'
        this.rules.push({ kind, pattern: compiled, action: custom.action })
      } catch (err) {
        throw new PrivacyMaskError(`自定义脱敏正则不合法（${custom.id}）：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  private resolveAction(rule: Rule): PrivacyAction {
    return this.config.categoryActions?.[rule.kind] ?? rule.action ?? this.config.defaultAction ?? 'mask'
  }

  private placeholderFor(kind: string, raw: string): string {
    const existing = this.rawToPlaceholder.get(raw)
    if (existing) return existing
    const hash = createHmac('sha256', this.salt).update(`${kind}\0${raw}`).digest('hex').slice(0, 8)
    const token = `{{${kind}_${hash}}}`
    this.rawToPlaceholder.set(raw, token)
    this.placeholderToRaw.set(token, raw)
    return token
  }

  maskString(text: string): { text: string; findings: PrivacyFinding[]; blocked: boolean } {
    if (!this.config.enabled || !text) return { text, findings: [], blocked: false }
    const findings: PrivacyFinding[] = []
    let blocked = false
    let output = text

    // 先替换曾脱敏过的原值，确保历史出现过的敏感词再次以变体边界出现时仍保持一致占位符
    for (const [raw, placeholder] of this.rawToPlaceholder) {
      if (output.includes(raw)) {
        output = output.split(raw).join(placeholder)
      }
    }

    for (const rule of this.rules) {
      const re = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`)
      output = output.replace(re, (match) => {
        if (this.neverMask.has(match)) return match
        if (rule.validate && !rule.validate(match)) return match
        // 避免重复脱敏已生成的占位符
        if (/^\{\{[A-Z][A-Z0-9_]+_[0-9a-f]{8}\}\}$/.test(match)) return match
        const action = this.resolveAction(rule)
        const prefix3 = match.slice(0, 3)
        if (action === 'block') {
          blocked = true
          findings.push({ kind: rule.kind, action, length: match.length, prefix3 })
          return match
        }
        if (action === 'warn') {
          findings.push({ kind: rule.kind, action, length: match.length, prefix3 })
          return match
        }
        const placeholder = this.placeholderFor(rule.kind, match)
        findings.push({ kind: rule.kind, action: 'mask', length: match.length, prefix3, placeholder })
        return placeholder
      })
    }

    return { text: output, findings, blocked }
  }

  maskDeep<T>(value: T): { value: T; findings: PrivacyFinding[]; blocked: boolean } {
    if (!this.config.enabled) return { value, findings: [], blocked: false }
    const findings: PrivacyFinding[] = []
    let blocked = false
    const walk = (node: unknown): unknown => {
      if (typeof node === 'string') {
        const res = this.maskString(node)
        if (res.findings.length) findings.push(...res.findings)
        if (res.blocked) blocked = true
        return res.text
      }
      if (Array.isArray(node)) return node.map(walk)
      // 工具命名空间与类型索引只用于本机翻译，不属于上游负载。
      if (node instanceof Map || node instanceof Set) return node
      if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]))
      return node
    }
    return { value: walk(value) as T, findings, blocked }
  }

  unmaskString(text: string, jsonString = false): string {
    if (this.placeholderToRaw.size === 0 || !text || !text.includes('{{')) return text
    return text.replace(PLACEHOLDER_RE, (token) => {
      const raw = this.placeholderToRaw.get(token)
      return raw === undefined ? token : jsonString ? JSON.stringify(raw).slice(1, -1) : raw
    })
  }

  /**
   * 流式滑动窗口还原器：支持占位符被拆到任意长度的 SSE 分片（含单字节分片），
   * 正文文本与 tool_call.arguments 共用此还原器。
   */
  createStreamUnmasker(jsonString = false): { push(chunk: string): string; flush(): string } {
    let tail = ''
    return {
      push: (chunk: string) => {
        if (!chunk) return ''
        if (this.placeholderToRaw.size === 0) return chunk
        const combined = tail + chunk
        const doubleIdx = combined.lastIndexOf('{{')
        let split = combined.length
        if (doubleIdx !== -1 && combined.length - doubleIdx < MAX_PLACEHOLDER_LEN && /^\{\{[A-Za-z0-9_]*\}?$/.test(combined.slice(doubleIdx))) split = doubleIdx
        else if (combined.endsWith('{')) split--
        tail = combined.slice(split)
        return this.unmaskString(combined.slice(0, split), jsonString)
      },
      flush: () => {
        const out = this.unmaskString(tail, jsonString)
        tail = ''
        return out
      },
    }
  }

  clear(): void {
    this.rawToPlaceholder.clear()
    this.placeholderToRaw.clear()
  }
}

/** 供设置页「试测脱敏规则」使用的无副作用测试函数。 */
export function testPrivacyConfig(sample: string, config: BridgePrivacyConfig): PrivacyTestResponse {
  const session = new PrivacySession({ ...config, enabled: true })
  try {
    const masked = session.maskString(sample)
    const restoredText = session.unmaskString(masked.text)
    return {
      maskedText: masked.text,
      restoredText,
      matches: masked.findings,
      blocked: masked.blocked,
    }
  } finally {
    session.clear()
  }
}
