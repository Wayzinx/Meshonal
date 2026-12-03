import { describe, expect, it } from 'vitest'
import { redactSecretLeaks, scanSecretLeaks } from './secret-leak.js'

describe('secret-leak', () => {
  it('检测并脱敏常见凭据且保留普通文本', () => {
    const sample = [
      '部署成功，但日志里混入了 ghp_1234567890abcdefghij123456',
      '和 sk-proj-abcdefghijklmnopqrstuvwxyz1234',
      '以及 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload',
      '普通编号 REQ-001 保留不动',
    ].join('\n')

    const findings = scanSecretLeaks(sample)
    expect(findings.map(item => item.label)).toEqual(['GitHub 令牌', 'API 密钥', 'Bearer 凭据'])

    const redacted = redactSecretLeaks(sample)
    expect(redacted.labels).toEqual(['GitHub 令牌', 'API 密钥', 'Bearer 凭据'])
    expect(redacted.text).not.toContain('ghp_')
    expect(redacted.text).not.toContain('sk-proj-')
    expect(redacted.text).not.toContain('eyJhbGci')
    expect(redacted.text).toContain('[REDACTED:GitHub 令牌]')
    expect(redacted.text).toContain('REQ-001')
  })

  it('拦截完整 PEM 私钥块与 GitLab / AWS 凭据', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nAKIAIOSFODNN7EXAMPLE\nglpat-1234567890abcdefghij'
    const redacted = redactSecretLeaks(pem)
    expect(redacted.labels).toContain('私钥内容')
    expect(redacted.labels).toContain('API 密钥')
    expect(redacted.labels).toContain('GitLab 令牌')
    expect(redacted.text).not.toContain('MIIEowIBAAKCAQEA')
    expect(redacted.text).not.toContain('AKIAIOSFODNN7EXAMPLE')
  })
})
