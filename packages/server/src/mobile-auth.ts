import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'

/**
 * 手机端配对与可吊销 Bearer 会话（docs/design/47）。
 * 磁盘只落令牌的 SHA-256 哈希（0600，目录 0700），配对码仅存内存、一次性且 5 分钟过期。
 */
export type MobilePlatform = 'ios' | 'android'
export type MobilePushProvider = 'expo' | 'apns' | 'fcm'

export interface MobilePushRegistration {
  token: string
  platform: MobilePlatform
  provider: MobilePushProvider
  updatedAt: string
}

export interface MobileSessionRecord {
  id: string
  hash: string
  /** 绑定的成员 ID，本机无成员表时沿用管家的 'web' 身份并标记 localDefault。 */
  userId: string
  localDefault?: boolean
  deviceName: string
  platform: MobilePlatform
  appVersion?: string
  createdAt: string
  expiresAt: string
  lastSeenAt: string
  push?: MobilePushRegistration
}

export interface PublicMobileSession {
  id: string
  userId: string
  deviceName: string
  platform: MobilePlatform
  appVersion?: string
  createdAt: string
  expiresAt: string
  lastSeenAt: string
  hasPush: boolean
  pushProvider?: MobilePushProvider
  current?: boolean
}

export interface MobilePairStartResult {
  code: string
  expiresAt: string
  hubUrl: string
  qrUri: string
  userId: string
}

export interface MobilePairExchangeInput {
  code: string
  deviceName: string
  platform: MobilePlatform
  appVersion?: string
}

export interface MobileAuthOptions {
  root: string
  sessionTtlMs?: number
  pairTtlMs?: number
  now?: () => number
  /** 校验绑定账号是否仍允许访问（如启用内置登录时检查账号未被停用、本机默认会话是否仍合法）。 */
  validateSession?: (session: MobileSessionRecord) => boolean
}

interface PendingPair {
  hash: string
  userId: string
  localDefault: boolean
  hubUrl: string
  expiresAt: number
}

interface PersistedData {
  version: 1
  sessions: MobileSessionRecord[]
}

const DAY = 24 * 60 * 60_000
const DEFAULT_SESSION_TTL = 90 * DAY
const DEFAULT_PAIR_TTL = 5 * 60_000
const TOUCH_INTERVAL_MS = 5 * 60_000
const MAX_PENDING_PAIRS = 64
const MAX_SESSIONS_PER_USER = 32
const PAIR_PREFIX = 'mp_'
export const MOBILE_TOKEN_PREFIX = 'mt_'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** 规范化并校验手机直连的 Hub 地址：只允许 http/https，不带内嵌凭据、query 与 hash。 */
export function normalizeMobileHubUrl(raw: string): string {
  let parsed: URL
  try { parsed = new URL(raw.trim()) } catch { throw new Error('Hub 地址格式不合法，需要以 http:// 或 https:// 开头') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Hub 地址仅支持 http:// 或 https://')
  if (parsed.username || parsed.password) throw new Error('Hub 地址不能包含用户名或密码')
  if (parsed.search || parsed.hash) throw new Error('Hub 地址不能包含查询参数或片段')
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${pathname}`
}

/** 构造可供 App 内置相机和系统相机识别的扫码 Deep Link。 */
export function buildMobilePairUri(hubUrl: string, code: string): string {
  const normalized = normalizeMobileHubUrl(hubUrl)
  const params = new URLSearchParams({ hub: normalized, code, v: '1' })
  return `meshonal://pair?${params.toString()}`
}

/** 从 Authorization 头中读取手机 Bearer 令牌（仅接受 mt_ 前缀，避免与 Worker/MCP 令牌冲突）。 */
export function readMobileBearer(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim())
  const token = match?.[1]
  return token && token.startsWith(MOBILE_TOKEN_PREFIX) ? token : undefined
}

export function toPublicMobileSession(record: MobileSessionRecord, currentSessionId?: string): PublicMobileSession {
  return {
    id: record.id,
    userId: record.userId,
    deviceName: record.deviceName,
    platform: record.platform,
    ...(record.appVersion ? { appVersion: record.appVersion } : {}),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    lastSeenAt: record.lastSeenAt,
    hasPush: Boolean(record.push?.token),
    ...(record.push ? { pushProvider: record.push.provider } : {}),
    ...(currentSessionId ? { current: record.id === currentSessionId } : {}),
  }
}

export class MobileAuthService {
  private data: PersistedData = { version: 1, sessions: [] }
  private writes = Promise.resolve()
  private readonly file: string
  private readonly pending = new Map<string, PendingPair>()
  private readonly touching = new Set<string>()
  private readonly sessionStreams = new Map<string, Set<() => void>>()
  private readonly sessionTtl: number
  private readonly pairTtl: number
  private readonly now: () => number

  constructor(private readonly options: MobileAuthOptions) {
    this.file = join(options.root, 'mobile.json')
    this.sessionTtl = options.sessionTtlMs ?? DEFAULT_SESSION_TTL
    this.pairTtl = options.pairTtlMs ?? DEFAULT_PAIR_TTL
    this.now = options.now ?? Date.now
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as Partial<PersistedData>
      this.data = { version: 1, sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [] }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`读取手机端会话库失败：${(error as Error).message}`)
      }
    }
  }

  /** 生成一次性扫码配对码（仅放内存，5 分钟后失效）。 */
  createPairing(input: { userId: string; localDefault: boolean; hubUrl: string }): MobilePairStartResult {
    this.prunePending()
    const hubUrl = normalizeMobileHubUrl(input.hubUrl)
    const code = `${PAIR_PREFIX}${randomBytes(24).toString('base64url')}`
    const hash = sha256(code)
    const expiresMs = this.now() + this.pairTtl
    if (this.pending.size >= MAX_PENDING_PAIRS) {
      const oldest = this.pending.keys().next().value
      if (oldest) this.pending.delete(oldest)
    }
    this.pending.set(hash, { hash, userId: input.userId, localDefault: input.localDefault, hubUrl, expiresAt: expiresMs })
    return {
      code,
      expiresAt: new Date(expiresMs).toISOString(),
      hubUrl,
      qrUri: buildMobilePairUri(hubUrl, code),
      userId: input.userId,
    }
  }

  /** 手机扫码后用一次性配对码兑换长期可吊销的 Bearer 令牌。 */
  async exchangePairing(input: MobilePairExchangeInput): Promise<{ token: string; session: MobileSessionRecord }> {
    this.prunePending()
    const rawCode = input.code.trim()
    if (!rawCode.startsWith(PAIR_PREFIX)) throw new Error('配对码无效或已过期，请在电脑端重新生成二维码')
    const hash = sha256(rawCode)
    let matched: PendingPair | undefined
    for (const entry of this.pending.values()) {
      if (safeEqual(entry.hash, hash)) { matched = entry; break }
    }
    if (!matched || matched.expiresAt <= this.now()) {
      if (matched) this.pending.delete(matched.hash)
      throw new Error('配对码无效或已过期，请在电脑端重新生成二维码')
    }
    // 一次性使用：先删再发证，避免并发重放
    this.pending.delete(matched.hash)

    const deviceName = input.deviceName.trim().slice(0, 80) || (input.platform === 'ios' ? 'iPhone' : 'Android')
    const appVersion = input.appVersion?.trim().slice(0, 40) || undefined
    const token = `${MOBILE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const now = this.now()
    const at = new Date(now).toISOString()
    const record: MobileSessionRecord = {
      id: `mob_${randomBytes(6).toString('hex')}`,
      hash: sha256(token),
      userId: matched.userId,
      ...(matched.localDefault ? { localDefault: true } : {}),
      deviceName,
      platform: input.platform,
      ...(appVersion ? { appVersion } : {}),
      createdAt: at,
      expiresAt: new Date(now + this.sessionTtl).toISOString(),
      lastSeenAt: at,
    }
    if (this.options.validateSession && !this.options.validateSession(record)) {
      throw new Error('对应账号已停用或无权配对，请联系管理员')
    }
    await this.update(data => {
      const alive = data.sessions.filter(item => Date.parse(item.expiresAt) > now)
      const mine = alive.filter(item => item.userId === record.userId)
      const others = alive.filter(item => item.userId !== record.userId)
      const trimmed = mine.length >= MAX_SESSIONS_PER_USER ? mine.slice(mine.length - MAX_SESSIONS_PER_USER + 1) : mine
      data.sessions = [...others, ...trimmed, record]
    })
    return { token, session: record }
  }

  /** 验证手机 Bearer 令牌，有效时顺带做节流活跃时间更新与滑动续期。 */
  authenticate(token: string | undefined): MobileSessionRecord | undefined {
    if (!token || !token.startsWith(MOBILE_TOKEN_PREFIX)) return undefined
    const hash = sha256(token)
    const now = this.now()
    const session = this.data.sessions.find(item => safeEqual(item.hash, hash))
    if (!session || !this.isActive(session, now)) return undefined

    const needsRenew = Date.parse(session.expiresAt) - now < this.sessionTtl / 2
    const needsTouch = now - Date.parse(session.lastSeenAt) >= TOUCH_INTERVAL_MS
    if ((needsRenew || needsTouch) && !this.touching.has(session.id)) {
      this.touching.add(session.id)
      const nextSeen = new Date(now).toISOString()
      const nextExpires = needsRenew ? new Date(now + this.sessionTtl).toISOString() : undefined
      void this.update(data => {
        const target = data.sessions.find(item => item.id === session.id)
        if (!target) return
        target.lastSeenAt = nextSeen
        if (nextExpires) target.expiresAt = nextExpires
      }).catch(() => undefined).finally(() => this.touching.delete(session.id))
    }
    return session
  }

  watchSessionStream(sessionId: string, close: () => void): () => void {
    const session = this.data.sessions.find(item => item.id === sessionId)
    if (!session || !this.isActive(session)) {
      close()
      return () => {}
    }
    const streams = this.sessionStreams.get(sessionId) ?? new Set()
    streams.add(close)
    this.sessionStreams.set(sessionId, streams)
    return () => {
      streams.delete(close)
      if (!streams.size && this.sessionStreams.get(sessionId) === streams) this.sessionStreams.delete(sessionId)
    }
  }

  closeInactiveStreams(): void {
    if (!this.sessionStreams.size) return
    const active = new Set(this.data.sessions.filter(item => this.isActive(item)).map(item => item.id))
    for (const [sessionId, streams] of this.sessionStreams) {
      if (active.has(sessionId)) continue
      this.sessionStreams.delete(sessionId)
      for (const close of streams) close()
    }
  }

  private isActive(session: MobileSessionRecord, now = this.now()): boolean {
    return Date.parse(session.expiresAt) > now && (this.options.validateSession?.(session) ?? true)
  }

  listSessions(userId: string, currentSessionId?: string): PublicMobileSession[] {
    const now = this.now()
    return this.data.sessions
      .filter(item => item.userId === userId && this.isActive(item, now))
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
      .map(item => toPublicMobileSession(item, currentSessionId))
  }

  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    return this.update(data => {
      const before = data.sessions.length
      data.sessions = data.sessions.filter(item => !(item.userId === userId && item.id === sessionId))
      return data.sessions.length < before
    })
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token || !token.startsWith(MOBILE_TOKEN_PREFIX)) return
    const hash = sha256(token)
    await this.update(data => {
      data.sessions = data.sessions.filter(item => !safeEqual(item.hash, hash))
    })
  }

  async setPushToken(sessionId: string, reg: Omit<MobilePushRegistration, 'updatedAt'>): Promise<PublicMobileSession | undefined> {
    const token = reg.token.trim()
    if (!token || token.length > 512) throw new Error('推送令牌格式不合法')
    const updatedAt = new Date(this.now()).toISOString()
    return this.update(data => {
      const target = data.sessions.find(item => item.id === sessionId)
      if (!target) return undefined
      target.push = { token, platform: reg.platform, provider: reg.provider, updatedAt }
      return toPublicMobileSession(target, sessionId)
    })
  }

  async clearPushToken(sessionId: string): Promise<PublicMobileSession | undefined> {
    return this.update(data => {
      const target = data.sessions.find(item => item.id === sessionId)
      if (!target) return undefined
      delete target.push
      return toPublicMobileSession(target, sessionId)
    })
  }

  /** 返回该用户所有有效且登记了推送令牌的手机会话（供推送派发器使用）。 */
  pushTargets(userId: string): Array<{ sessionId: string; deviceName: string; push: MobilePushRegistration }> {
    const now = this.now()
    const out: Array<{ sessionId: string; deviceName: string; push: MobilePushRegistration }> = []
    for (const item of this.data.sessions) {
      if (item.userId !== userId || !item.push?.token || !this.isActive(item, now)) continue
      out.push({ sessionId: item.id, deviceName: item.deviceName, push: item.push })
    }
    return out
  }

  private prunePending(): void {
    const now = this.now()
    for (const [key, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(key)
    }
  }

  private async update<T>(fn: (data: PersistedData) => T): Promise<T> {
    const run = this.writes.then(async () => {
      const draft = structuredClone(this.data)
      const result = fn(draft)
      await mkdir(this.options.root, { recursive: true, mode: 0o700 })
      await chmod(this.options.root, 0o700)
      const temp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(temp, `${JSON.stringify(draft, null, 2)}\n`, { mode: 0o600 })
        await rename(temp, this.file)
      } finally {
        await rm(temp, { force: true })
      }
      this.data = draft
      this.closeInactiveStreams()
      return result
    })
    this.writes = run.then(() => undefined, () => undefined)
    return run
  }
}
