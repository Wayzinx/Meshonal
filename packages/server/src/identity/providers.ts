/**
 * 平台登录方式（docs/design/44）：GitHub、飞书 / Lark、Google、任意 OIDC（企业 SSO）与微信。
 * 都走授权码，服务端用 secret 换令牌（微信不支持 PKCE，其余都带）；身份以提供方的不可变 ID（subject）为准，登录名和邮箱只作展示与匹配。
 */
export type LoginProviderKind = 'github' | 'feishu' | 'google' | 'oidc' | 'wechat'

export interface LoginProfile {
  provider: string
  /** 提供方内不可变的 ID：GitHub 数字 id、飞书 open_id、OIDC sub、微信 unionid（没有时 openid） */
  subject: string
  name: string
  login?: string
  /** 提供方确认过的邮箱（未验证的不放进来） */
  emails: string[]
  avatarUrl?: string
  /** 飞书 tenant_key / OIDC iss：同名 subject 在不同租户里是不同的人 */
  tenant?: string
}

export interface LoginStart { state: string; redirectUri: string; codeChallenge: string; nonce: string }
export interface LoginFinish { code: string; redirectUri: string; codeVerifier: string; nonce: string }

export interface LoginProvider {
  id: string
  kind: LoginProviderKind
  label: string
  /** 飞书登录用的应用 ID：和机器人是同一个应用时，登录拿到的 open_id 就是群消息里的 open_id */
  appId?: string
  authorizeUrl(start: LoginStart): Promise<string>
  exchange(finish: LoginFinish): Promise<LoginProfile>
}

type Fetch = typeof fetch

async function readJson(response: Response, what: string): Promise<Record<string, unknown>> {
  const text = await response.text()
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error(`${what}返回的不是 JSON（HTTP ${response.status}）`) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what}返回格式不对`)
  const record = value as Record<string, unknown>
  if (!response.ok) throw new Error(`${what}失败（HTTP ${response.status}）：${String(record.error_description ?? record.msg ?? record.error ?? record.message ?? '').slice(0, 200)}`)
  return record
}

const str = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const timeout = () => AbortSignal.timeout(15_000)

function github(clientId: string, clientSecret: string, fetcher: Fetch): LoginProvider {
  return {
    id: 'github', kind: 'github', label: 'GitHub',
    async authorizeUrl({ state, redirectUri, codeChallenge }) {
      const url = new URL('https://github.com/login/oauth/authorize')
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, scope: 'read:user user:email', state,
        code_challenge: codeChallenge, code_challenge_method: 'S256', allow_signup: 'false' }).toString()
      return url.toString()
    },
    async exchange({ code, redirectUri, codeVerifier }) {
      const token = await readJson(await fetcher('https://github.com/login/oauth/access_token', { method: 'POST', signal: timeout(),
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, code_verifier: codeVerifier }) }), 'GitHub 换令牌')
      const access = str(token.access_token)
      if (!access) throw new Error(`GitHub 没有给出访问令牌：${String(token.error_description ?? token.error ?? '')}`)
      const headers = { authorization: `Bearer ${access}`, accept: 'application/vnd.github+json', 'user-agent': 'meshonal' }
      const user = await readJson(await fetcher('https://api.github.com/user', { headers, signal: timeout() }), '读取 GitHub 用户')
      const emails = await fetcher('https://api.github.com/user/emails', { headers, signal: timeout() })
      const rows: unknown = emails.ok ? await emails.json() : []
      const verified = Array.isArray(rows) ? rows.flatMap(row => {
        const item = row as Record<string, unknown>
        return item.verified === true && str(item.email) ? [{ email: str(item.email)!.toLowerCase(), primary: item.primary === true }] : []
      }).sort((a, b) => Number(b.primary) - Number(a.primary)).map(item => item.email) : []
      if (typeof user.id !== 'number') throw new Error('GitHub 用户信息缺少 id')
      return { provider: 'github', subject: String(user.id), login: str(user.login), name: str(user.name) ?? str(user.login) ?? String(user.id),
        emails: [...new Set(verified)], ...(str(user.avatar_url) ? { avatarUrl: str(user.avatar_url) } : {}) }
    },
  }
}

/** 飞书（cn）与 Lark（intl）是两套域名，接口相同。 */
function feishu(appId: string, appSecret: string, region: 'cn' | 'intl', fetcher: Fetch): LoginProvider {
  const accounts = region === 'intl' ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn'
  const open = region === 'intl' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
  return {
    id: 'feishu', kind: 'feishu', label: region === 'intl' ? 'Lark' : '飞书', appId,
    async authorizeUrl({ state, redirectUri, codeChallenge }) {
      const url = new URL(`${accounts}/open-apis/authen/v1/authorize`)
      url.search = new URLSearchParams({ client_id: appId, response_type: 'code', redirect_uri: redirectUri, state,
        code_challenge: codeChallenge, code_challenge_method: 'S256' }).toString()
      return url.toString()
    },
    async exchange({ code, redirectUri, codeVerifier }) {
      const token = await readJson(await fetcher(`${open}/open-apis/authen/v2/oauth/token`, { method: 'POST', signal: timeout(),
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ grant_type: 'authorization_code', client_id: appId, client_secret: appSecret, code, redirect_uri: redirectUri, code_verifier: codeVerifier }) }), '飞书换令牌')
      const access = str(token.access_token)
      if (!access) throw new Error(`飞书没有给出访问令牌：${String(token.error_description ?? token.msg ?? '')}`)
      const info = await readJson(await fetcher(`${open}/open-apis/authen/v1/user_info`, { headers: { authorization: `Bearer ${access}` }, signal: timeout() }), '读取飞书用户')
      if (info.code !== 0) throw new Error(`读取飞书用户失败：${String(info.msg ?? info.code)}`)
      const data = (info.data ?? {}) as Record<string, unknown>
      const openId = str(data.open_id)
      if (!openId) throw new Error('飞书用户信息缺少 open_id')
      // 企业邮箱由租户管理员分配，算确认过的；个人填的 email 不算
      const enterprise = str(data.enterprise_email)?.toLowerCase()
      return { provider: 'feishu', subject: openId, name: str(data.name) ?? str(data.en_name) ?? openId, emails: enterprise ? [enterprise] : [],
        ...(str(data.avatar_url) ? { avatarUrl: str(data.avatar_url) } : {}), ...(str(data.tenant_key) ? { tenant: str(data.tenant_key) } : {}) }
    },
  }
}

interface Discovery { authorization_endpoint: string; token_endpoint: string; issuer: string }

/** 标准 OIDC：Google 也是它。id_token 直接从令牌端点经 TLS 拿到，按 OIDC Core 3.1.3.7 校验 iss / aud / exp / nonce 即可，不必验签。 */
function oidc(id: string, label: string, kind: 'google' | 'oidc', issuer: string, clientId: string, clientSecret: string, fetcher: Fetch): LoginProvider {
  let discovery: Promise<Discovery> | undefined
  const discover = () => discovery ??= (async () => {
    const doc = await readJson(await fetcher(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { signal: timeout() }), `${label} 发现文档`)
    const value = { authorization_endpoint: str(doc.authorization_endpoint), token_endpoint: str(doc.token_endpoint), issuer: str(doc.issuer) }
    if (!value.authorization_endpoint || !value.token_endpoint || !value.issuer) throw new Error(`${label} 发现文档缺少端点`)
    return value as Discovery
  })().catch(error => { discovery = undefined; throw error })
  return {
    id, kind, label,
    async authorizeUrl({ state, redirectUri, codeChallenge, nonce }) {
      const url = new URL((await discover()).authorization_endpoint)
      url.search = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirectUri, scope: 'openid email profile',
        state, nonce, code_challenge: codeChallenge, code_challenge_method: 'S256', ...(kind === 'google' ? { prompt: 'select_account' } : {}) }).toString()
      return url.toString()
    },
    async exchange({ code, redirectUri, codeVerifier, nonce }) {
      const meta = await discover()
      const token = await readJson(await fetcher(meta.token_endpoint, { method: 'POST', signal: timeout(),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret, code_verifier: codeVerifier }).toString() }), `${label} 换令牌`)
      const claims = decodeIdToken(str(token.id_token))
      const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
      if (claims.iss !== meta.issuer || !audience.includes(clientId)) throw new Error(`${label} 的 id_token 签发方或受众不对`)
      if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now() - 60_000) throw new Error(`${label} 的 id_token 已过期`)
      if (claims.nonce !== nonce) throw new Error(`${label} 的 id_token nonce 不匹配`)
      const sub = str(claims.sub)
      if (!sub) throw new Error(`${label} 的 id_token 缺少 sub`)
      const email = str(claims.email)?.toLowerCase()
      return { provider: id, subject: sub, tenant: meta.issuer, name: str(claims.name) ?? str(claims.preferred_username) ?? email ?? sub,
        login: str(claims.preferred_username), emails: email && claims.email_verified === true ? [email] : [],
        ...(str(claims.picture) ? { avatarUrl: str(claims.picture) } : {}) }
    },
  }
}

/**
 * 微信开放平台"网站应用"扫码登录：需要企业认证过的开放平台账号。
 * 微信不给邮箱，新账号只能凭邀请链接或首个账号认领进来。接口出错时 HTTP 仍是 200，错误在 errcode 里。
 */
function wechat(appId: string, appSecret: string, fetcher: Fetch): LoginProvider {
  const call = async (url: URL, what: string) => {
    const body = await readJson(await fetcher(url, { signal: timeout() }), what)
    if (body.errcode !== undefined && body.errcode !== 0) throw new Error(`${what}失败：${String(body.errmsg ?? body.errcode).slice(0, 200)}`)
    return body
  }
  return {
    id: 'wechat', kind: 'wechat', label: '微信',
    async authorizeUrl({ state, redirectUri }) {
      const url = new URL('https://open.weixin.qq.com/connect/qrconnect')
      url.search = new URLSearchParams({ appid: appId, redirect_uri: redirectUri, response_type: 'code', scope: 'snsapi_login', state }).toString()
      return `${url}#wechat_redirect`
    },
    async exchange({ code }) {
      const tokenUrl = new URL('https://api.weixin.qq.com/sns/oauth2/access_token')
      tokenUrl.search = new URLSearchParams({ appid: appId, secret: appSecret, code, grant_type: 'authorization_code' }).toString()
      const token = await call(tokenUrl, '微信换令牌')
      const access = str(token.access_token), openId = str(token.openid)
      if (!access || !openId) throw new Error('微信没有给出访问令牌或 openid')
      const infoUrl = new URL('https://api.weixin.qq.com/sns/userinfo')
      infoUrl.search = new URLSearchParams({ access_token: access, openid: openId }).toString()
      const info = await call(infoUrl, '读取微信用户')
      const unionId = str(info.unionid) ?? str(token.unionid)
      const avatar = str(info.headimgurl)?.replace(/^http:\/\//, 'https://')
      return { provider: 'wechat', subject: unionId ?? openId, name: str(info.nickname) ?? '微信用户', emails: [], ...(avatar ? { avatarUrl: avatar } : {}) }
    },
  }
}

function decodeIdToken(token: string | undefined): Record<string, unknown> {
  const payload = token?.split('.')[1]
  if (!payload) throw new Error('登录响应缺少 id_token')
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown> }
  catch { throw new Error('id_token 解析失败') }
}

/**
 * 从环境变量读登录方式；一个都没配就是本机模式（不需要登录）。
 * 飞书默认复用机器人应用（MESHONAL_FEISHU_APP_ID / SECRET / REGION），这样登录得到的 open_id 与群消息里的一致。
 */
export function loginProvidersFromEnv(env: NodeJS.ProcessEnv, fetcher: Fetch = fetch): LoginProvider[] {
  const value = (name: string) => env[name]?.trim() || undefined
  const pair = (prefix: string, what: string): [string, string] | undefined => {
    const id = value(`${prefix}_CLIENT_ID`), secret = value(`${prefix}_CLIENT_SECRET`)
    if (!id && !secret) return undefined
    if (!id || !secret) throw new Error(`启用${what}登录需要同时设置 ${prefix}_CLIENT_ID 和 ${prefix}_CLIENT_SECRET`)
    return [id, secret]
  }
  const providers: LoginProvider[] = []
  const gh = pair('MESHONAL_AUTH_GITHUB', ' GitHub ')
  if (gh) providers.push(github(gh[0], gh[1], fetcher))
  if (value('MESHONAL_AUTH_FEISHU') && !['0', 'false', 'off'].includes(value('MESHONAL_AUTH_FEISHU')!.toLowerCase())) {
    const appId = value('MESHONAL_AUTH_FEISHU_APP_ID') ?? value('MESHONAL_FEISHU_APP_ID')
    const secret = value('MESHONAL_AUTH_FEISHU_APP_SECRET') ?? value('MESHONAL_FEISHU_APP_SECRET')
    if (!appId || !secret) throw new Error('启用飞书登录需要飞书应用：设置 MESHONAL_FEISHU_APP_ID / MESHONAL_FEISHU_APP_SECRET（或 MESHONAL_AUTH_FEISHU_APP_ID / _APP_SECRET）')
    const region = (value('MESHONAL_AUTH_FEISHU_REGION') ?? value('MESHONAL_FEISHU_REGION'))?.toLowerCase()
    providers.push(feishu(appId, secret, region === 'intl' || region === 'lark' ? 'intl' : 'cn', fetcher))
  }
  const google = pair('MESHONAL_AUTH_GOOGLE', ' Google ')
  if (google) providers.push(oidc('google', 'Google', 'google', 'https://accounts.google.com', google[0], google[1], fetcher))
  const wx = [value('MESHONAL_AUTH_WECHAT_APP_ID'), value('MESHONAL_AUTH_WECHAT_APP_SECRET')] as const
  if (wx[0] || wx[1]) {
    if (!wx[0] || !wx[1]) throw new Error('启用微信登录需要同时设置 MESHONAL_AUTH_WECHAT_APP_ID 和 MESHONAL_AUTH_WECHAT_APP_SECRET')
    providers.push(wechat(wx[0], wx[1], fetcher))
  }
  const sso = pair('MESHONAL_AUTH_OIDC', '企业 SSO ')
  if (sso) {
    const issuer = value('MESHONAL_AUTH_OIDC_ISSUER')
    if (!issuer?.startsWith('https://') && !issuer?.startsWith('http://127.0.0.1') && !issuer?.startsWith('http://localhost')) throw new Error('企业 SSO 需要 https 的 MESHONAL_AUTH_OIDC_ISSUER')
    providers.push(oidc('oidc', value('MESHONAL_AUTH_OIDC_LABEL') ?? '企业 SSO', 'oidc', issuer, sso[0], sso[1], fetcher))
  }
  return providers
}
