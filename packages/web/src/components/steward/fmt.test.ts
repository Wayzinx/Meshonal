import { describe, expect, it } from 'vitest'
import { replyError } from './fmt.js'

describe('设备会话错误的展示', () => {
  it('把多轮 401 原始响应折成一条排查建议，不回显密钥片段、请求 ID 或服务地址', () => {
    const raw = Array.from({ length: 4 }, (_, i) => [
      'unexpected status 401 Unauthorized:',
      '{"error":{"message":"Incorrect API key provided: masked***tail","code":"invalid_api_key"}}',
      `url: https://example.invalid/v1/responses, request id: req-example-${i}`,
    ].join('\n')).join('\n')
    const shown = replyError(raw, 'codex')!
    expect(shown.match(/401/g)).toHaveLength(1)
    expect(shown).toContain('API 密钥')
    expect(shown).toContain('服务地址')
    expect(shown).not.toMatch(/masked|tail|example|req-|https|responses|invalid_api_key|[{}]/)
  })

  it.each(['status 401', 'HTTP/2 401', '401 Unauthorized', 'HTTP 401 Unauthorized: {"error":'])('截断的日志也能识别 %s', (error) => {
    expect(replyError(error, 'codex')).toContain('身份验证失败（401）')
  })

  it.each(['{"code":"invalid_api_key"}', 'Incorrect API key provided: masked***tail'])('只有密钥错误时不补写状态码', (error) => {
    const shown = replyError(error, 'codex')
    expect(shown).toContain('身份验证失败')
    expect(shown).not.toMatch(/masked|tail|401|invalid_api_key/)
  })

  it('历史回执里并发限流与命令执行失败分别展示', () => {
    const raw = 'Concurrency limit exceeded for user, please retry later\nexceeded retry limit, last status: 429 Too Many Requests, request id: req-hidden'
    expect(replyError(raw, 'codex')).toContain('并发已达上限（429）')
    expect(replyError(raw, 'codex')).not.toContain('req-hidden')
    expect(replyError(raw, 'other')).toEqual(raw)
  })

  it('保留其他 Agent、普通管家和非身份验证错误的原文', () => {
    const reason = 'unexpected status 401 Unauthorized'
    expect(replyError(reason, 'claude-code')).toBe(reason)
    expect(replyError(reason)).toBe(reason)
    for (const error of ['unexpected status 429', '文件第 401 行有误', '设备不在线', undefined]) {
      expect(replyError(error, 'codex')).toBe(error)
    }
  })
})
