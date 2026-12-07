import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SpaceMember } from '@meshonal/core'
import { body, decode, HttpError, json, validateWriteRequest } from '../http.js'
import { AuthFlowError, safeNext, type AuthErrorCode, type IdentityService } from './service.js'
import type { PlatformUser } from './store.js'

/**
 * /api/auth/*（docs/design/44）。这些路由在通用身份校验之前处理：登录页要在没登录时就能打开。
 * 会话放 HttpOnly + SameSite=Lax cookie；HTTPS 部署用 __Host- 前缀，防同站子域写入。
 * 写操作沿用 validateWriteRequest（同源 + JSON），跨站表单和简单请求都过不来。
 */
export interface AuthHttpOptions {
  service: IdentityService
  /** MESHONAL_PUBLIC_URL：回调地址按它拼，必须和在登录方后台登记的一致 */
  publicUrl?: string
  /** 空间成员表；空间不存在时 undefined */
  members(spaceId: string): Promise<SpaceMember[] | undefined>
  local(request: IncomingMessage): boolean
  onAccountDisabled?(): void
}

const STATUS: Record<AuthErrorCode, number> = {
  state_invalid: 400, provider_error: 502, not_invited: 403, invite_invalid: 400, identity_taken: 409, disabled: 403,
  last_identity: 409, unknown_provider: 404, unknown_user: 404, last_admin: 409,
}

export function readCookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || undefined
  }
  return undefined
}

export function authCookies(publicUrl: string | undefined) {
  const secure = Boolean(publicUrl?.startsWith('https://'))
  const prefix = secure ? '__Host-' : ''
  const set = (name: string, value: string, maxAge: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
  return { session: `${prefix}meshonal_session`, state: `${prefix}meshonal_login`, set }
}

function redirect(response: ServerResponse, location: string, cookies: string[] = []): void {
  response.writeHead(302, { location, 'cache-control': 'no-store', ...(cookies.length ? { 'set-cookie': cookies } : {}) })
  response.end()
}

const loginError = (code: string, message: string) => `/login?${new URLSearchParams({ error: code, message: message.slice(0, 300) })}`

export function createAuthHttp(options: AuthHttpOptions) {
  const { service } = options
  const cookies = authCookies(options.publicUrl)

  const origin = (request: IncomingMessage) => {
    if (options.publicUrl) return options.publicUrl
    if (options.local(request)) return `http://${request.headers.host}`
    throw new HttpError(500, '启用登录需要设置 MESHONAL_PUBLIC_URL（Hub 对外的访问地址，要和在登录方后台登记的回调地址一致）')
  }
  const callbackUri = (request: IncomingMessage, provider: string) => `${origin(request)}/api/auth/callback/${encodeURIComponent(provider)}`

  /** 当前请求的登录会话（没登录时 undefined）。 */
  const session = (request: IncomingMessage) => service.enabled ? service.authenticate(readCookie(request, cookies.session)) : undefined
  const signedIn = (request: IncomingMessage) => {
    const current = session(request)
    if (!current) throw new HttpError(401, '请先登录')
    return current
  }
  const requireAdmin = (user: PlatformUser) => {
    if (!user.admin) throw new HttpError(403, '只有 Hub 管理员可以管理账号')
  }

  const view = (user: PlatformUser, currentSession?: string) => ({
    user: service.publicUser(user),
    identities: user.identities.map(({ provider, subject, login, tenant, linkedAt }) => ({ provider, subject, linkedAt, ...(login ? { login } : {}), ...(tenant ? { tenant } : {}) })),
    sessions: service.store.sessions.filter(item => item.userId === user.id && Date.parse(item.expiresAt) > Date.now())
      .map(({ id, createdAt, expiresAt, userAgent }) => ({ id, createdAt, expiresAt, current: id === currentSession, ...(userAgent ? { userAgent } : {}) })),
  })

  async function handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith('/api/auth/')) return false
    response.setHeader('cache-control', 'private, no-store')
    const method = request.method ?? 'GET'
    const path = url.pathname.slice('/api/auth'.length)
    const param = (pattern: RegExp) => pattern.exec(path)?.slice(1).map(decode)

    if (method === 'GET' && path === '/config') {
      const current = session(request)
      json(response, { enabled: service.enabled, providers: service.providers, bootstrap: Boolean(service.bootstrapPath),
        ...(current ? { user: service.publicUser(current.user) } : {}) })
      return true
    }

    const start = param(/^\/login\/([^/]+)$/)
    if (method === 'GET' && start) {
      const read = (name: string) => url.searchParams.get(name) ?? undefined
      try {
        const flow = await service.startLogin(start[0]!, { redirectUri: callbackUri(request, start[0]!), next: read('next'),
          invite: read('invite'), bootstrap: read('bootstrap') })
        redirect(response, flow.url, [cookies.set(cookies.state, flow.state, 600)])
      } catch (error) {
        if (!(error instanceof AuthFlowError)) throw error
        redirect(response, loginError(error.code, error.message))
      }
      return true
    }

    const back = param(/^\/callback\/([^/]+)$/)
    if (method === 'GET' && back) {
      const clear = cookies.set(cookies.state, '', 0)
      // 用户在登录方页面点了"拒绝"
      if (url.searchParams.get('error') && !url.searchParams.get('code')) {
        redirect(response, loginError('provider_error', '已取消登录'), [clear])
        return true
      }
      try {
        const done = await service.finishLogin(back[0]!, { code: url.searchParams.get('code') ?? undefined, state: url.searchParams.get('state') ?? undefined,
          browserState: readCookie(request, cookies.state), userAgent: request.headers['user-agent'] })
        redirect(response, done.next, done.token ? [clear, cookies.set(cookies.session, done.token, Math.floor(service.ttlMs / 1000))] : [clear])
      } catch (error) {
        if (!(error instanceof AuthFlowError)) throw error
        redirect(response, loginError(error.code, error.message), [clear])
      }
      return true
    }

    if (method === 'POST' && path === '/logout') {
      validateWriteRequest(request)
      await service.logout(readCookie(request, cookies.session))
      response.setHeader('set-cookie', cookies.set(cookies.session, '', 0))
      json(response, { ok: true })
      return true
    }

    try {
      return await authed(request, response, method, path, param)
    } catch (error) {
      if (error instanceof AuthFlowError) throw new HttpError(STATUS[error.code], error.message)
      throw error
    }
  }

  async function authed(request: IncomingMessage, response: ServerResponse, method: string, path: string, param: (pattern: RegExp) => string[] | undefined): Promise<boolean> {
    if (method === 'GET' && path === '/me') {
      const { user, session: current } = signedIn(request)
      json(response, view(user, current.id))
      return true
    }

    const link = param(/^\/link\/([^/]+)$/)
    if (method === 'POST' && link) {
      validateWriteRequest(request)
      const { user } = signedIn(request)
      const input = await body(request, true)
      const flow = await service.startLogin(link[0]!, { redirectUri: callbackUri(request, link[0]!), link: user.id,
        next: typeof input.next === 'string' ? safeNext(input.next) : '/account' })
      response.setHeader('set-cookie', cookies.set(cookies.state, flow.state, 600))
      json(response, { url: flow.url })
      return true
    }

    const unlink = param(/^\/identities\/([^/]+)\/([^/]+)$/)
    if (method === 'DELETE' && unlink) {
      validateWriteRequest(request)
      const { user } = signedIn(request)
      json(response, view(await service.unlink(user.id, unlink[0]!, unlink[1]!)))
      return true
    }

    const revoke = param(/^\/sessions\/([^/]+)$/)
    if (method === 'DELETE' && revoke) {
      validateWriteRequest(request)
      const { user } = signedIn(request)
      if (!await service.revokeSession(user.id, revoke[0]!)) throw new HttpError(404, '没有这个登录设备')
      json(response, { ok: true })
      return true
    }

    if (method === 'POST' && path === '/invites') {
      validateWriteRequest(request)
      const { user } = signedIn(request)
      const input = await body(request)
      if (typeof input.spaceId !== 'string' || typeof input.memberId !== 'string') throw new HttpError(400, '需要 spaceId 和 memberId')
      const members = await options.members(input.spaceId)
      if (!members) throw new HttpError(404, '空间不存在')
      if (members.find(member => member.id === user.id)?.role !== 'owner') throw new HttpError(403, '只有空间 owner 可以生成邀请链接')
      if (!members.some(member => member.id === input.memberId)) throw new HttpError(404, `空间里没有成员 ${input.memberId}`)
      const invite = await service.createInvite(input.spaceId, input.memberId, user.id)
      json(response, { ...invite, url: `${origin(request)}${invite.path}` })
      return true
    }

    if (method === 'GET' && path === '/users') {
      const { user } = signedIn(request)
      json(response, user.admin
        ? service.store.users.map(item => ({ ...service.publicUser(item), disabled: item.disabled === true, emails: item.emails,
          providers: item.identities.map(identity => identity.provider), ...(item.lastLoginAt ? { lastLoginAt: item.lastLoginAt } : {}) }))
        : service.directory().map(({ id, name, avatarUrl }) => ({ id, name, ...(avatarUrl ? { avatarUrl } : {}) })))
      return true
    }

    const toggle = param(/^\/users\/([^/]+)$/)
    if (method === 'PATCH' && toggle) {
      validateWriteRequest(request)
      const { user } = signedIn(request)
      requireAdmin(user)
      const input = await body(request)
      if (typeof input.disabled !== 'boolean') throw new HttpError(400, '需要 disabled: true / false')
      if (toggle[0] === user.id && input.disabled) throw new HttpError(409, '不能停用自己')
      const updated = await service.setDisabled(toggle[0]!, input.disabled)
      if (updated.disabled) options.onAccountDisabled?.()
      json(response, service.publicUser(updated))
      return true
    }

    throw new HttpError(404, 'API 路由不存在')
  }

  return { handle, session, cookies }
}
