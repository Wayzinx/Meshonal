import { describe, expect, it } from 'vitest'
import type { ProviderConfig } from '@meshonal/core'
import { createProviderBridge } from './index.js'
import { PrivacySession, testPrivacyConfig } from './privacy.js'
import { ProviderGroupRouter, validateProviderGroups } from './router.js'
import { createReasoningLoopGuardMiddleware, createThinkTagsMiddleware, LoopAbortError } from './middleware.js'

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('docs/design/38 协议桥隐私脱敏、多上游路由组、中间件与 Gemini 桥接', () => {
  it('双向内存占位符脱敏：确定性不破缓存、单字节分片还原到正文与 tool_call', () => {
    const secret = 'sk-proj-abc1234567890XYZ987654321'
    const session = new PrivacySession({ enabled: true })
    const r1 = session.maskString(`配置密钥=${secret} 且联系 ops@company.io 忽略 a@example.com`)
    const r2 = session.maskString(`再次引用 ${secret}`)
    expect(r1.text).not.toContain(secret)
    expect(r1.text).toContain('a@example.com')
    const placeholder = r1.findings.find((f) => f.kind === 'API_KEY')!.placeholder!
    expect(r2.text).toContain(placeholder) // 跨轮次确定性一致，绝不破坏 Prompt Cache

    // 模拟 1 字节超碎流式分片还原
    const unmasker = session.createStreamUnmasker()
    const payload = `{"cmd":"export KEY=${placeholder}"}`
    let restored = ''
    for (const ch of payload) restored += unmasker.push(ch)
    restored += unmasker.flush()
    expect(restored).toBe(`{"cmd":"export KEY=${secret}"}`)

    const dry = testPrivacyConfig(`Token: ${secret}`, { enabled: true })
    expect(dry.maskedText).not.toContain(secret)
    expect(dry.restoredText).toBe(`Token: ${secret}`)
    session.clear()
  })

  it('工具 JSON 中的引号和反斜线在分片还原后仍能正确解析', () => {
    const secret = 'fixture"with\\slash'
    const session = new PrivacySession({ enabled: true, customPatterns: [{ id: 'fixture', label: 'FIXTURE', pattern: 'fixture"with\\\\slash' }] })
    const masked = session.maskString(secret)
    expect(masked.text).not.toBe(secret)
    const unmasker = session.createStreamUnmasker(true)
    const restored = [...JSON.stringify({ value: masked.text })].map(char => unmasker.push(char)).join('') + unmasker.flush()
    expect(JSON.parse(restored)).toEqual({ value: secret })
  })

  it('协议桥端到端：请求脱敏 + 响应流 tool_call 参数还原 + block/Fail-Closed', async () => {
    const secret = 'ghp_1234567890abcdefghij1234567890'
    let seenByVendor = ''
    const bridge = createProviderBridge({
      resolveSecret: () => 'upstream-key',
      fetch: async (_url, init) => {
        seenByVendor = String(init?.body ?? '')
        const m = /\{\{GITHUB_TOKEN_[0-9a-f]{8}\}\}/.exec(seenByVendor)
        const ph = m?.[0] ?? 'MISSING'
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'run', arguments: `{"token":"${ph.slice(0, 10)}` } }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: `${ph.slice(10)}"}` } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ])
      },
    })
    const route = await bridge.open(
      { id: 'ds', protocol: 'openai-chat', baseURL: 'https://api.example.com/v1', apiKeyEnv: 'DS_KEY' },
      'anthropic-messages',
      { privacy: { enabled: true } },
    )
    const res = await fetch(`${route.provider.baseURL}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${route.env.MESHONAL_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ds-chat', stream: false, messages: [{ role: 'user', content: `use ${secret}` }] }),
    })
    expect(res.status).toBe(200)
    expect(seenByVendor).not.toContain(secret)
    const json = (await res.json()) as { content: Array<{ type: string; input?: { token?: string } }> }
    expect(json.content.find((c) => c.type === 'tool_use')?.input?.token).toBe(secret)
    await route.close()

    // Fail-Closed：自定义正则错误返回 503
    const badRoute = await bridge.open(
      { id: 'ds', protocol: 'openai-chat', baseURL: 'https://api.example.com/v1', apiKeyEnv: 'DS_KEY' },
      'anthropic-messages',
      { privacy: { enabled: true, customPatterns: [{ id: 'bad', label: 'BAD', pattern: '[unclosed' }] } },
    )
    const badRes = await fetch(`${badRoute.provider.baseURL}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${badRoute.env.MESHONAL_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ds-chat', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(badRes.status).toBe(503)
    await bridge.close()
  })

  it('路由组：静态环校验、Prompt-Cache 粘性亲和与请求内 429 无感故障转移', async () => {
    const providers: Record<string, ProviderConfig> = {
      p1: { protocol: 'openai-chat', baseURL: 'https://p1.example.com/v1', apiKeyEnv: 'K1' },
      p2: { protocol: 'openai-chat', baseURL: 'https://p2.example.com/v1', apiKeyEnv: 'K2' },
    }
    expect(
      validateProviderGroups(
        { a: { strategy: 'order', members: [{ provider: 'group:b' }] }, b: { strategy: 'order', members: [{ provider: 'group:a' }] } },
        providers,
      )[0],
    ).toContain('循环引用')

    const router = new ProviderGroupRouter()
    const g = { strategy: 'least_used' as const, members: [{ provider: 'p1' }, { provider: 'p2' }], cacheStickySec: 300 }
    const cands = router.resolveCandidates('g1', g, providers)
    router.recordSuccess('g1', cands[0]!, 100, { affinityKey: 'run1:dev', cacheStickySec: 300 })
    // 即使 least_used 下 p2 调用次数更少，但在缓存粘性窗口内同会话依然锁在 p1
    expect(router.planAttemptOrder('g1', g, cands, { affinityKey: 'run1:dev' })[0]!.providerId).toBe('p1')
    expect(router.planAttemptOrder('g1', g, cands, { affinityKey: 'run2:dev' })[0]!.providerId).toBe('p2')

    const calls: string[] = []
    const audits: Array<{ kind: string }> = []
    const bridge = createProviderBridge({
      resolveSecret: () => 'k',
      fetch: async (url) => {
        const u = String(url)
        calls.push(u)
        if (u.includes('p1.example.com')) return new Response('rate limited', { status: 429, headers: { 'retry-after': '12' } })
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'fallback ok' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ])
      },
    })
    const route = await bridge.open(
      { id: 'p1', ...providers.p1! },
      'anthropic-messages',
      {
        affinityKey: 'run:node',
        group: {
          id: 'pool',
          providers,
          config: { strategy: 'order', members: [{ provider: 'p1' }, { provider: 'p2' }], intraRequestFailover: { enabled: true, maxSwitches: 2 } },
        },
        onAudit: (e) => audits.push(e),
      },
    )
    const res = await fetch(`${route.provider.baseURL}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${route.env.MESHONAL_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', stream: false, messages: [{ role: 'user', content: 'hello' }] }),
    })
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(audits.some((a) => a.kind === 'failover')).toBe(true)
    await bridge.close()
  })

  it('中间件 think-tags 切分提取与 reasoning-loop-guard 循环截断 + Gemini SSE 上游翻译', async () => {
    const thinkMw = createThinkTagsMiddleware()
    const out = [
      thinkMw.onEvent!({ type: 'text', text: '前<thi' }, {} as never),
      thinkMw.onEvent!({ type: 'text', text: 'nk>思考过程</th' }, {} as never),
      thinkMw.onEvent!({ type: 'text', text: 'ink>答案' }, {} as never),
    ].flat().filter(Boolean)
    expect(out).toEqual([
      { type: 'text', text: '前' },
      { type: 'thinking', text: '思考过程' },
      { type: 'text', text: '答案' },
    ])

    const loopMw = createReasoningLoopGuardMiddleware({ minChunkChars: 32, repeatThreshold: 4, minTotalChars: 400 })
    const unit = 'Let me reconsider the exact same step again. '
    expect(() => {
      for (let i = 0; i < 15; i++) loopMw.onEvent!({ type: 'thinking', text: unit }, {} as never)
    }).toThrow(LoopAbortError)

    // Gemini SSE 桥接往返
    const bridge = createProviderBridge({
      resolveSecret: () => 'gem-key',
      fetch: async (url) => {
        expect(String(url)).toContain(':streamGenerateContent?alt=sse')
        return sseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'plan' }, { text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })}\n\n`,
        ])
      },
    })
    expect(bridge.supports('anthropic-messages', 'gemini')).toBe(true)
    const route = await bridge.open(
      { id: 'gem', protocol: 'gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEM_KEY' },
      'anthropic-messages',
      { model: 'gemini-2.5-pro' },
    )
    const res = await fetch(`${route.provider.baseURL}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${route.env.MESHONAL_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-pro', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { content: Array<{ type: string; text?: string; thinking?: string }> }
    expect(body.content.some((c) => c.type === 'thinking' && c.thinking === 'plan')).toBe(true)
    expect(body.content.some((c) => c.type === 'text' && c.text === 'done')).toBe(true)
    await bridge.close()
  })
})
