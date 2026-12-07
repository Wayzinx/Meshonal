import type { IncomingMessage, ServerResponse } from 'node:http'
import { body, decode, HttpError, json, validateWriteRequest } from './http.js'
import {
  readMobileBearer,
  type MobileAuthService,
  type MobilePlatform,
  type MobilePushProvider,
  type MobileSessionRecord,
} from './mobile-auth.js'

/**
 * /api/mobile/* 路由（docs/design/47）：
 * - /pair/exchange 在通用鉴权前处理（手机尚未拿到令牌，凭一次性配对码兑换）；
 * - 其余路由在通用鉴权之后执行，按当前操作者隔离会话与推送令牌。
 */
export interface MobileHttpOptions {
  service: MobileAuthService
  publicUrl?: string
  serverVersion?: string
  resolveOwner(request: IncomingMessage): { userId: string; localDefault: boolean }
  describeUser(userId: string, localDefault: boolean): { id: string; name?: string; avatarUrl?: string; admin?: boolean }
}

function readPlatform(value: unknown): MobilePlatform {
  if (value === 'ios' || value === 'android') return value
  throw new HttpError(400, 'platform 必须是 ios 或 android')
}

function readPushProvider(value: unknown): MobilePushProvider {
  if (value === 'expo' || value === 'apns' || value === 'fcm') return value
  throw new HttpError(400, 'provider 必须是 expo、apns 或 fcm')
}

function defaultHubUrl(request: IncomingMessage, publicUrl?: string): string {
  if (publicUrl) return publicUrl
  const host = request.headers.host || '127.0.0.1:4870'
  return `http://${host}`
}

export function createMobileHttp(options: MobileHttpOptions) {
  const { service } = options

  /** 当前请求携带的手机 Bearer 会话（无效或未带时 undefined）。 */
  const session = (request: IncomingMessage): MobileSessionRecord | undefined => service.authenticate(readMobileBearer(request))

  /** 免鉴权路由：仅允许扫码配对兑换接口，避免暴露其它任何状态。 */
  async function handlePublic(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== '/api/mobile/pair/exchange') return false
    response.setHeader('cache-control', 'no-store')
    if (request.method !== 'POST') throw new HttpError(405, '仅支持 POST')
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      throw new HttpError(415, '写请求必须使用 application/json')
    }
    const input = await body(request, false, 4096)
    const code = typeof input.code === 'string' ? input.code.trim() : ''
    if (!code) throw new HttpError(400, '缺少配对码 code')
    const platform = readPlatform(input.platform)
    const deviceName = typeof input.deviceName === 'string' ? input.deviceName : ''
    const appVersion = typeof input.appVersion === 'string' ? input.appVersion : undefined
    try {
      const exchanged = await service.exchangePairing({ code, deviceName, platform, appVersion })
      const user = options.describeUser(exchanged.session.userId, Boolean(exchanged.session.localDefault))
      json(response, {
        token: exchanged.token,
        session: {
          id: exchanged.session.id,
          userId: exchanged.session.userId,
          deviceName: exchanged.session.deviceName,
          platform: exchanged.session.platform,
          ...(exchanged.session.appVersion ? { appVersion: exchanged.session.appVersion } : {}),
          createdAt: exchanged.session.createdAt,
          expiresAt: exchanged.session.expiresAt,
          lastSeenAt: exchanged.session.lastSeenAt,
          hasPush: false,
          current: true,
        },
        user,
        server: { version: options.serverVersion ?? '0.0.0' },
      })
      return true
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error))
    }
  }

  /** 鉴权后路由：配对发起、已配对手机列表/吊销、退出、推送令牌注册。 */
  async function handleAuthed(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith('/api/mobile/')) return false
    response.setHeader('cache-control', 'private, no-store')
    const method = request.method ?? 'GET'
    const path = url.pathname.slice('/api/mobile'.length)

    if (method === 'POST' && path === '/pair') {
      validateWriteRequest(request)
      // 手机令牌不能再签发新的长期会话：否则泄露的令牌可以自我复制，吊销原会话也清不干净
      if (session(request)) throw new HttpError(403, '请在电脑端控制台或 CLI 生成配对二维码')
      const owner = options.resolveOwner(request)
      const input = await body(request, true, 4096)
      const hubUrl = typeof input.hubUrl === 'string' && input.hubUrl.trim() ? input.hubUrl.trim() : defaultHubUrl(request, options.publicUrl)
      try {
        json(response, service.createPairing({ userId: owner.userId, localDefault: owner.localDefault, hubUrl }))
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error))
      }
      return true
    }

    if (method === 'GET' && path === '/sessions') {
      const owner = options.resolveOwner(request)
      const current = session(request)
      json(response, { sessions: service.listSessions(owner.userId, current?.id) })
      return true
    }

    const revoke = /^\/sessions\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && revoke) {
      validateWriteRequest(request)
      const owner = options.resolveOwner(request)
      const id = decode(revoke[1]!)
      if (!await service.revokeSession(owner.userId, id)) throw new HttpError(404, '没有这个手机会话')
      json(response, { ok: true })
      return true
    }

    if (method === 'POST' && path === '/logout') {
      validateWriteRequest(request)
      const token = readMobileBearer(request)
      if (!token) throw new HttpError(400, '当前请求不是手机会话')
      await service.logout(token)
      json(response, { ok: true })
      return true
    }

    if (method === 'PUT' && path === '/push-token') {
      validateWriteRequest(request)
      const current = session(request)
      if (!current) throw new HttpError(403, '只有手机端会话可以注册推送令牌')
      const input = await body(request, false, 4096)
      const token = typeof input.token === 'string' ? input.token : ''
      const platform = readPlatform(input.platform ?? current.platform)
      const provider = readPushProvider(input.provider ?? 'expo')
      try {
        const updated = await service.setPushToken(current.id, { token, platform, provider })
        if (!updated) throw new HttpError(404, '手机会话不存在')
        json(response, { session: updated })
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(400, error instanceof Error ? error.message : String(error))
      }
      return true
    }

    if (method === 'DELETE' && path === '/push-token') {
      validateWriteRequest(request)
      const current = session(request)
      if (!current) throw new HttpError(403, '只有手机端会话可以清除推送令牌')
      const updated = await service.clearPushToken(current.id)
      if (!updated) throw new HttpError(404, '手机会话不存在')
      json(response, { session: updated })
      return true
    }

    throw new HttpError(404, 'API 路由不存在')
  }

  return { session, handlePublic, handleAuthed }
}
