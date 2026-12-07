import { describe, expect, it } from 'vitest'
import { loginProvidersFromEnv, type LoginProvider } from './providers.js'

type Route = (url: URL, init?: RequestInit) => unknown
/** 按 "METHOD host/path" 路由的假 fetch；返回 [状态码, JSON] 或直接 JSON */
function fakeFetch(routes: Record<string, Route>, seen: Array<{ url: URL; init?: RequestInit }> = []): typeof fetch {
  return (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    seen.push({ url, init })
    const route = routes[`${init?.method ?? 'GET'} ${url.host}${url.pathname}`]
    if (!route) return new Response('{"error":"not found"}', { status: 404 })
    const value = route(url, init)
    const [status, body] = Array.isArray(value) && typeof value[0] === 'number' ? value as [number, unknown] : [200, value]
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

const start = { state: 's1', redirectUri: 'https://hub.example/api/auth/callback/x', codeChallenge: 'c1', nonce: 'n1' }
const finish = { code: 'code-1', redirectUri: start.redirectUri, codeVerifier: 'v1', nonce: 'n1' }
const only = (providers: LoginProvider[], id: string) => providers.find(provider => provider.id === id)!
const idToken = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`

describe('GitHub', () => {
  it('授权地址带 PKCE；只收已验证的邮箱，主邮箱排前', async () => {
    const seen: Array<{ url: URL; init?: RequestInit }> = []
    const github = only(loginProvidersFromEnv({ MESHONAL_AUTH_GITHUB_CLIENT_ID: 'gh-id', MESHONAL_AUTH_GITHUB_CLIENT_SECRET: 'gh-secret' }, fakeFetch({
      'POST github.com/login/oauth/access_token': () => ({ access_token: 'gho_x' }),
      'GET api.github.com/user': () => ({ id: 42, login: 'octocat', name: null, avatar_url: 'https://avatars.example/42' }),
      'GET api.github.com/user/emails': () => [
        { email: 'Old@Example.com', verified: true, primary: false },
        { email: 'fake@example.com', verified: false, primary: false },
        { email: 'main@example.com', verified: true, primary: true },
      ],
    }, seen)), 'github')
    const url = new URL(await github.authorizeUrl(start))
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: 'gh-id', state: 's1', code_challenge: 'c1', code_challenge_method: 'S256' })
    expect(await github.exchange(finish)).toEqual({ provider: 'github', subject: '42', login: 'octocat', name: 'octocat',
      emails: ['main@example.com', 'old@example.com'], avatarUrl: 'https://avatars.example/42' })
    expect(JSON.parse(String(seen[0]!.init!.body))).toMatchObject({ code: 'code-1', code_verifier: 'v1' })
  })
})

describe('飞书', () => {
  it('复用机器人应用；只把企业邮箱当作确认过的邮箱；Lark 走国际域名', async () => {
    const routes = (host: string) => ({
      [`POST ${host}/open-apis/authen/v2/oauth/token`]: () => ({ code: 0, access_token: 'u-x' }),
      [`GET ${host}/open-apis/authen/v1/user_info`]: () => ({ code: 0, data: { open_id: 'ou_1', name: '张三', email: 'me@qq.com', enterprise_email: 'Zhang@Corp.com', tenant_key: 't1' } }),
    })
    const feishu = only(loginProvidersFromEnv({ MESHONAL_AUTH_FEISHU: '1', MESHONAL_FEISHU_APP_ID: 'cli_bot', MESHONAL_FEISHU_APP_SECRET: 's' }, fakeFetch(routes('open.feishu.cn'))), 'feishu')
    expect(feishu).toMatchObject({ label: '飞书', appId: 'cli_bot' })
    expect(new URL(await feishu.authorizeUrl(start)).host).toBe('accounts.feishu.cn')
    expect(await feishu.exchange(finish)).toEqual({ provider: 'feishu', subject: 'ou_1', name: '张三', emails: ['zhang@corp.com'], tenant: 't1' })
    const lark = only(loginProvidersFromEnv({ MESHONAL_AUTH_FEISHU: 'on', MESHONAL_FEISHU_APP_ID: 'cli_bot', MESHONAL_FEISHU_APP_SECRET: 's', MESHONAL_FEISHU_REGION: 'intl' }, fakeFetch(routes('open.larksuite.com'))), 'feishu')
    expect(lark.label).toBe('Lark')
    expect((await lark.exchange(finish)).subject).toBe('ou_1')
  })
})

describe('OIDC / Google', () => {
  const env = { MESHONAL_AUTH_OIDC_CLIENT_ID: 'app', MESHONAL_AUTH_OIDC_CLIENT_SECRET: 's', MESHONAL_AUTH_OIDC_ISSUER: 'https://sso.corp.example', MESHONAL_AUTH_OIDC_LABEL: 'Corp SSO' }
  const sso = (claims: Record<string, unknown>) => only(loginProvidersFromEnv(env, fakeFetch({
    'GET sso.corp.example/.well-known/openid-configuration': () => ({ issuer: 'https://sso.corp.example', authorization_endpoint: 'https://sso.corp.example/authorize', token_endpoint: 'https://sso.corp.example/token' }),
    'POST sso.corp.example/token': () => ({ access_token: 'a', id_token: idToken(claims) }),
  })), 'oidc')
  const good = { iss: 'https://sso.corp.example', aud: 'app', exp: Math.floor(Date.now() / 1000) + 600, nonce: 'n1', sub: 'u-1', email: 'Wang@Corp.example', email_verified: true, name: '王五' }

  it('校验 iss / aud / exp / nonce；只收 email_verified 的邮箱', async () => {
    const provider = sso(good)
    expect(provider.label).toBe('Corp SSO')
    expect(new URL(await provider.authorizeUrl(start)).searchParams.get('nonce')).toBe('n1')
    expect(await provider.exchange(finish)).toMatchObject({ provider: 'oidc', subject: 'u-1', tenant: 'https://sso.corp.example', emails: ['wang@corp.example'] })
    expect((await sso({ ...good, email_verified: false }).exchange(finish)).emails).toEqual([])
    await expect(sso({ ...good, nonce: 'other' }).exchange(finish)).rejects.toThrow('nonce')
    await expect(sso({ ...good, aud: 'someone-else' }).exchange(finish)).rejects.toThrow('受众')
    await expect(sso({ ...good, exp: 1 }).exchange(finish)).rejects.toThrow('过期')
  })

  it('企业 SSO 的 issuer 必须是 https', () => {
    expect(() => loginProvidersFromEnv({ ...env, MESHONAL_AUTH_OIDC_ISSUER: 'http://sso.corp.example' })).toThrow('https')
  })
})

describe('微信', () => {
  it('扫码地址带 #wechat_redirect；以 unionid 为准；errcode 当作失败', async () => {
    const env = { MESHONAL_AUTH_WECHAT_APP_ID: 'wx1', MESHONAL_AUTH_WECHAT_APP_SECRET: 's' }
    const wechat = (token: Record<string, unknown>) => only(loginProvidersFromEnv(env, fakeFetch({
      'GET api.weixin.qq.com/sns/oauth2/access_token': () => token,
      'GET api.weixin.qq.com/sns/userinfo': () => ({ openid: 'o1', nickname: '小明', headimgurl: 'http://wx.qlogo.cn/a', unionid: 'u1' }),
    })), 'wechat')
    const provider = wechat({ access_token: 'a', openid: 'o1' })
    const url = await provider.authorizeUrl(start)
    expect(url).toMatch(/^https:\/\/open\.weixin\.qq\.com\/connect\/qrconnect\?appid=wx1&.*scope=snsapi_login.*#wechat_redirect$/)
    expect(await provider.exchange(finish)).toEqual({ provider: 'wechat', subject: 'u1', name: '小明', emails: [], avatarUrl: 'https://wx.qlogo.cn/a' })
    await expect(wechat({ errcode: 40029, errmsg: 'invalid code' }).exchange(finish)).rejects.toThrow('invalid code')
  })
})

it('没有配置时是本机模式；只配了一半时说清楚缺哪个变量', () => {
  expect(loginProvidersFromEnv({})).toEqual([])
  expect(() => loginProvidersFromEnv({ MESHONAL_AUTH_GITHUB_CLIENT_ID: 'x' })).toThrow('MESHONAL_AUTH_GITHUB_CLIENT_SECRET')
  expect(() => loginProvidersFromEnv({ MESHONAL_AUTH_FEISHU: '1' })).toThrow('MESHONAL_FEISHU_APP_ID')
  expect(loginProvidersFromEnv({ MESHONAL_AUTH_FEISHU: 'off' })).toEqual([])
})
