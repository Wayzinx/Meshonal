import { describe, expect, it } from 'vitest'
import { ApiRequestError, readApiResponse } from './response'

describe('HTTP 响应解析保留错误契约', () => {
  it.each([
    [502, '<!doctype html><title>Bad Gateway</title>'],
    [500, ''],
    [500, '{bad json'],
    [400, 'null'],
    [503, '"busy"'],
  ])('非业务 JSON 错误 %s 不泄漏正文且保留上下文', async (status, body) => {
    await expect(readApiResponse(new Response(body, { status }), 'PATCH', '/space/runtime')).rejects.toMatchObject({
      name: 'ApiRequestError', status, request: { method: 'PATCH', path: '/space/runtime' },
    })
    try { await readApiResponse(new Response(body, { status }), 'PATCH', '/space/runtime') } catch (e) {
      expect(e).toBeInstanceOf(ApiRequestError)
      expect((e as Error).message).not.toContain('<!doctype')
    }
  })
  it('业务错误保留原文、detail及响应体', async () => {
    const data = { error: '输入非法', detail: { field: 'models' } }
    await expect(readApiResponse(new Response(JSON.stringify(data), { status: 400 }), 'PATCH', '/space/runtime')).rejects.toMatchObject({ status: 400, message: '输入非法', detail: data.detail, body: data })
  })
  it('成功 JSON 与空 204 按原协议返回', async () => {
    expect(await readApiResponse(new Response('{"ok":true}'), 'GET', '/space')).toEqual({ ok: true })
    expect(await readApiResponse(new Response(null, { status: 204 }), 'DELETE', '/space/agents/x')).toBeUndefined()
  })
  it('成功状态的畸形正文不再抛无上下文 SyntaxError', async () => {
    await expect(readApiResponse(new Response('oops'), 'GET', '/space')).rejects.toMatchObject({ status: 200, request: { method: 'GET', path: '/space' } })
  })
})
