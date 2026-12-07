import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initProject } from '@meshonal/core'
import { createServer, type RunningServer } from './index.js'
import { buildMobilePairUri, MobileAuthService, normalizeMobileHubUrl } from './mobile-auth.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function makeTempProject(members?: Array<{ id: string; name: string; role: 'owner' | 'maintainer' | 'member' | 'viewer' }>) {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-mobile-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  await initProject(dir, { name: 'MobileTest' })
  if (members) {
    const file = join(dir, 'meshonal.config.json')
    const cfg = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    cfg.members = members
    await writeFile(file, `${JSON.stringify(cfg, null, 2)}\n`)
  }
  return dir
}

describe('mobile-auth unit', () => {
  it('规范化 Hub 地址并拒绝非法协议或内嵌凭据', () => {
    expect(normalizeMobileHubUrl('https://hub.example.com/')).toBe('https://hub.example.com')
    expect(normalizeMobileHubUrl('http://192.168.1.20:4870///')).toBe('http://192.168.1.20:4870')
    expect(() => normalizeMobileHubUrl('javascript:alert(1)')).toThrow()
    expect(() => normalizeMobileHubUrl('http://user:pass@192.168.1.20:4870')).toThrow()
    expect(() => normalizeMobileHubUrl('https://hub.example.com?a=1')).toThrow()
    expect(buildMobilePairUri('https://hub.example.com/', 'mp_abc')).toBe(
      'meshonal://pair?hub=https%3A%2F%2Fhub.example.com&code=mp_abc&v=1',
    )
  })

  it('配对码过期即失效且磁盘不存明文令牌', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-mobile-store-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    let clock = 1_700_000_000_000
    const service = new MobileAuthService({ root: dir, pairTtlMs: 5_000, now: () => clock })
    const pair = service.createPairing({ userId: 'alice', localDefault: false, hubUrl: 'https://hub.example.com' })
    clock += 6_000
    await expect(service.exchangePairing({ code: pair.code, deviceName: 'iPhone', platform: 'ios' })).rejects.toThrow('已过期')

    const fresh = service.createPairing({ userId: 'alice', localDefault: false, hubUrl: 'https://hub.example.com' })
    const exchanged = await service.exchangePairing({ code: fresh.code, deviceName: 'iPhone 16', platform: 'ios' })
    expect(exchanged.token.startsWith('mt_')).toBe(true)
    const rawFile = await readFile(join(dir, 'mobile.json'), 'utf8')
    expect(rawFile).not.toContain(exchanged.token)
    expect(service.authenticate(exchanged.token)?.userId).toBe('alice')
  })
})

describe('mobile pairing & bearer HTTP integration', () => {
  it('本机单人模式扫码配对、Bearer 访问管家/设备、触发隐私安全推送并可退出吊销', async () => {
    const dir = await makeTempProject()
    const pushes: Array<{ url: string; body: unknown }> = []
    const pushFetch: typeof fetch = async (input, init) => {
      pushes.push({ url: String(input), body: JSON.parse(String(init?.body ?? 'null')) })
      return new Response(JSON.stringify({ data: [{ status: 'ok' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const server: RunningServer = await createServer({ projectDir: dir, port: 0, mobilePushFetch: pushFetch })
    cleanups.push(() => server.close())

    // 1. 本机控制台生成一次性二维码配对码
    const pairRes = await fetch(`${server.url}/api/mobile/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hubUrl: 'http://192.168.1.9:4870' }),
    })
    expect(pairRes.status).toBe(200)
    const pair = await pairRes.json() as { code: string; qrUri: string; hubUrl: string }
    expect(pair.code.startsWith('mp_')).toBe(true)
    expect(pair.qrUri).toContain('meshonal://pair?')

    // 2. 手机扫码兑换 Bearer 令牌；重复兑换必须被拒
    const exchangeRes = await fetch(`${server.url}/api/mobile/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pair.code, deviceName: '我的 iPhone', platform: 'ios', appVersion: '0.1.0' }),
    })
    expect(exchangeRes.status).toBe(200)
    const exchanged = await exchangeRes.json() as { token: string; session: { id: string; deviceName: string }; user: { id: string } }
    expect(exchanged.token.startsWith('mt_')).toBe(true)
    expect(exchanged.session.deviceName).toBe('我的 iPhone')

    const replay = await fetch(`${server.url}/api/mobile/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pair.code, deviceName: '窃听者', platform: 'android' }),
    })
    expect(replay.status).toBe(400)

    const authHeaders = { authorization: `Bearer ${exchanged.token}`, 'content-type': 'application/json' }

    // 手机令牌不能再签发配对码（否则泄露后能自我复制出新会话）
    const selfPair = await fetch(`${server.url}/api/mobile/pair`, { method: 'POST', headers: authHeaders, body: '{}' })
    expect(selfPair.status).toBe(403)

    // 3. 手机携带 Bearer 访问身份、个人设备与管家会话，且 x-meshonal-user 伪造被忽略
    const ident = await (await fetch(`${server.url}/api/identity`, {
      headers: { authorization: `Bearer ${exchanged.token}`, 'x-meshonal-user': 'spoofed' },
    })).json() as { mode: string; mobile?: boolean; id?: string }
    expect(ident.mode).toBe('gateway')
    expect(ident.mobile).toBe(true)
    expect(ident.id).toBe('web')

    const devs = await fetch(`${server.url}/api/me/devices`, { headers: { authorization: `Bearer ${exchanged.token}` } })
    expect(devs.status).toBe(200)
    expect(await devs.json()).toEqual([])

    // 4. 注册 Expo 推送令牌，发一轮个人管家消息，确认推送发出且不泄露用户正文
    const pushReg = await fetch(`${server.url}/api/mobile/push-token`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ token: 'ExponentPushToken[test-token-123]', platform: 'ios', provider: 'expo' }),
    })
    expect(pushReg.status).toBe(200)
    expect((await pushReg.json() as { session: { hasPush: boolean } }).session.hasPush).toBe(true)

    const secretText = '请检查 secret-api-key-999 的状态'
    const threadRes = await fetch(`${server.url}/api/steward/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: secretText }),
    })
    expect(threadRes.status).toBe(200)
    const created = await threadRes.json() as { thread: { id: string } }

    // 等待离线规则回复落定并派发推送
    await vi.waitFor(() => { expect(pushes.length).toBeGreaterThan(0) }, { timeout: 5_000 })
    const sentPayload = JSON.stringify(pushes[0]!.body)
    expect(sentPayload).toContain('ExponentPushToken[test-token-123]')
    expect(sentPayload).toContain(created.thread.id)
    expect(sentPayload).not.toContain('secret-api-key-999')

    const stream = await fetch(`${server.url}/api/steward/threads/${created.thread.id}/stream`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(5_000),
    })
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    expect((await reader.read()).done).toBe(false)

    // 5. 清除推送令牌与退出登录
    const clearPush = await fetch(`${server.url}/api/mobile/push-token`, {
      method: 'DELETE',
      headers: authHeaders,
      body: '{}',
    })
    expect(clearPush.status).toBe(200)
    expect((await clearPush.json() as { session: { hasPush: boolean } }).session.hasPush).toBe(false)

    const logoutRes = await fetch(`${server.url}/api/mobile/logout`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    })
    expect(logoutRes.status).toBe(200)
    while (!(await reader.read()).done) { /* 读取已入队的回放，直到服务端关闭连接 */ }
    expect((await fetch(`${server.url}/api/identity`, { headers: authHeaders })).status).toBe(401)
    expect((await fetch(`${server.url}/api/mobile/sessions`, { headers: authHeaders })).status).toBe(401)
    const listAfter = await (await fetch(`${server.url}/api/mobile/sessions`)).json() as { sessions: unknown[] }
    expect(listAfter.sessions).toEqual([])
  })

  it('0.0.0.0 远程监听模式：未配对请求一律 401，已配对成员令牌可用且吊销立即生效', async () => {
    const dir = await makeTempProject([{ id: 'alice', name: 'Alice', role: 'owner' }])
    vi.stubEnv('MESHONAL_IDENTITY_GATEWAY_TOKEN', 'gw-secret-token')
    const server: RunningServer = await createServer({ projectDir: dir, host: '0.0.0.0', port: 0 })
    cleanups.push(() => server.close())
    const base = server.url.replace('0.0.0.0', '127.0.0.1')

    // 未鉴权远程请求必须 401
    expect((await fetch(`${base}/api/steward/threads`)).status).toBe(401)

    // 经可信网关身份生成 alice 的手机配对码
    const pairRes = await fetch(`${base}/api/mobile/pair`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-meshonal-gateway-token': 'gw-secret-token',
        'x-meshonal-user': 'alice',
      },
      body: '{}',
    })
    expect(pairRes.status).toBe(200)
    const { code } = await pairRes.json() as { code: string }

    // 手机免鉴权兑换令牌
    const exchangeRes = await fetch(`${base}/api/mobile/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Pixel 9', platform: 'android' }),
    })
    expect(exchangeRes.status).toBe(200)
    const { token, session } = await exchangeRes.json() as { token: string; session: { id: string } }

    // 携带手机 Bearer 可访问 alice 的管家与设备
    const threads = await fetch(`${base}/api/steward/threads`, { headers: { authorization: `Bearer ${token}` } })
    expect(threads.status).toBe(200)

    const ident = await (await fetch(`${base}/api/identity`, {
      headers: { authorization: `Bearer ${token}`, 'x-meshonal-user': 'bob' },
    })).json() as { id?: string }
    expect(ident.id).toBe('alice')

    // 在桌面端吊销该手机会话后，立即 401
    const revoke = await fetch(`${base}/api/mobile/sessions/${session.id}`, {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
        'x-meshonal-gateway-token': 'gw-secret-token',
        'x-meshonal-user': 'alice',
      },
      body: '{}',
    })
    expect(revoke.status).toBe(200)
    expect((await fetch(`${base}/api/steward/threads`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401)
  })
})
