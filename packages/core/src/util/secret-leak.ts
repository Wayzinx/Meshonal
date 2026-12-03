export interface SecretLeakFinding {
  label: string
  match: string
}

const SECRET_LEAK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '私钥内容', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { label: '私钥头', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { label: 'GitHub 令牌', pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { label: 'GitLab 令牌', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'API 密钥', pattern: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g },
  { label: 'Peer 令牌', pattern: /\bclp_[A-Za-z0-9_-]{32,}\b/g },
  { label: 'Bearer 凭据', pattern: /\bAuthorization:\s*Bearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi },
]

/** 扫描外发文本中疑似泄露的敏感凭据（不依赖已配置密钥表，兜底拦截模型意外吐出的凭据）。 */
export function scanSecretLeaks(text: string): SecretLeakFinding[] {
  if (!text) return []
  const findings: SecretLeakFinding[] = []
  for (const { label, pattern } of SECRET_LEAK_PATTERNS) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      findings.push({ label, match: match[0] })
    }
  }
  return findings
}

/** 脱敏外发文本中的高危凭据，返回脱敏后文本及命中的类型列表。 */
export function redactSecretLeaks(text: string): { text: string; labels: string[] } {
  if (!text) return { text, labels: [] }
  const labels = new Set<string>()
  let output = text
  for (const { label, pattern } of SECRET_LEAK_PATTERNS) {
    pattern.lastIndex = 0
    output = output.replace(pattern, () => {
      labels.add(label)
      return `[REDACTED:${label}]`
    })
  }
  return { text: output, labels: [...labels] }
}
