import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SpaceMember } from '@meshonal/core'
import type { LoginProfile, LoginProvider } from './providers.js'
import { IdentityStore, newToken, tokenHash, type PlatformInvite, type PlatformSession, type PlatformUser, type SetupProviderRef } from './store.js'

/**
 * 登录、账号认领与会话（docs/design/44）。
 *
 * 认领规则是这里最要紧的安全点：成员 id 就是空间权限，所以新账号只在有确证时才拿到一个已存在的成员 id：
 * 成员登记的邮箱与登录方确认过的邮箱一致、空间飞书绑定里登记的 open_id 与登录的 open_id 一致（同一个应用）、
 * 或 owner 给这个成员生成的一次性邀请链接。其余新账号的 id 一律避开所有空间里已有的成员 id，免得同名就继承别人的权限。
 */
export interface SpaceMembers {
  spaceId: string
  members: SpaceMember[]
  /** 空间飞书绑定里的 open_id → 成员 id */
  feishu?: Array<{ openId: string; memberId: string }>
}

export type AuthErrorCode = 'state_invalid' | 'provider_error' | 'not_invited' | 'invite_invalid' | 'identity_taken' | 'disabled' | 'last_identity' | 'unknown_provider' | 'unknown_user' | 'last_admin'

export class AuthFlowError extends Error {
  constructor(readonly code: AuthErrorCode, message: string) { super(message) }
}

export interface IdentityServiceOptions {
  root: string
  providers: LoginProvider[]
  directory: () => Promise<SpaceMembers[]>
  /** MESHONAL_AUTH_ADMINS：总能登录，并标记为 Hub 管理员 */
  admins?: string
  /** MESHONAL_AUTH_ALLOW：不需要邀请就能注册的人 */
  allow?: string
  /** 和机器人同一个飞书应用时，登录的 open_id 能直接对上群绑定 */
  feishuBotAppId?: string
  sessionTtlMs?: number
  now?: () => number
}

interface PendingLogin {
  provider: string
  verifier: string
  nonce: string
  redirectUri: string
  next: string
  link?: string
  invite?: string
  bootstrap?: string
  expires: number
}

export interface PublicUser { id: string; name: string; avatarUrl?: string; email?: string; admin: boolean }

/** 新账号自动起名时避开的词，免得在成员表里和系统角色混淆；web 是匿名身份，任何账号都不能用 */
const RESERVED = new Set(['web', 'automation', 'steward', 'system', 'lead', 'agent', 'admin', 'root', 'engine', 'server'])
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,159}$/
const claimable = (id: string) => MEMBER_ID.test(id) && id !== 'web'
const DAY = 24 * 60 * 60_000
const PENDING_MS = 10 * 60_000
const INVITE_MS = 7 * DAY

/** 名单写法：email:a@b.com、email:*@company.com、github:<登录名>、feishu:<tenant_key>|*、oidc:*（企业 SSO 的所有人）。 */
export function parseMatchers(raw: string | undefined): Array<[string, string]> {
  const rows = (raw ?? '').split(/[\s,]+/).map(item => item.trim()).filter(Boolean)
  return rows.map(item => {
    const index = item.indexOf(':')
    const kind = item.slice(0, index).toLowerCase(), value = item.slice(index + 1).toLowerCase()
    if (index <= 0 || !value) throw new Error(`登录名单条目格式不对：${item}（例如 email:*@company.com、github:octocat）`)
    if (!['email', 'github', 'feishu', 'oidc', 'google'].includes(kind)) throw new Error(`登录名单不认识 ${kind}:（可用 email / github / feishu / oidc / google）`)
    // GitHub、Google 的 * 等于"任何人"，不允许
    if (value === '*' && (kind === 'github' || kind === 'google' || kind === 'email')) throw new Error(`登录名单不能放开所有 ${kind} 用户：${item}`)
    if (kind === 'email' && !/^(?:\*|[^@\s*]+)@[^@\s*]+\.[^@\s*]+$/.test(value)) throw new Error(`邮箱名单条目不对：${item}`)
    return [kind, value]
  })
}

function matches(profile: LoginProfile, provider: LoginProvider, rules: Array<[string, string]>): boolean {
  return rules.some(([kind, value]) => {
    if (kind === 'email') return profile.emails.some(email => value.startsWith('*@') ? email.endsWith(value.slice(1)) : email === value)
    if (kind === 'github') return provider.kind === 'github' && profile.login?.toLowerCase() === value
    if (kind === 'feishu') return provider.kind === 'feishu' && (value === '*' || profile.tenant?.toLowerCase() === value)
    if (kind === 'oidc') return provider.kind === 'oidc' && value === '*'
    return false
  })
}

const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const challenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')

export function safeNext(next: string | undefined): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') && !next.startsWith('/api/') ? next : '/'
}

export class IdentityService {
  readonly store: IdentityStore
  private readonly pending = new Map<string, PendingLogin>()
  private readonly renewing = new Set<string>()
  private readonly admins: Array<[string, string]>
  private readonly allow: Array<[string, string]>
  private readonly ttl: number
  private readonly now: () => number
  /** 还没有任何账号、也没配管理员名单时，用启动日志里的一次性链接认领第一个账号 */
  private bootstrapToken: string | undefined

  constructor(private readonly options: IdentityServiceOptions) {
    this.store = new IdentityStore(options.root)
    this.admins = parseMatchers(options.admins)
    this.allow = parseMatchers(options.allow)
    this.ttl = options.sessionTtlMs ?? 30 * DAY
    this.now = options.now ?? Date.now
  }

  get enabled(): boolean { return this.options.providers.length > 0 }
  get ttlMs(): number { return this.ttl }
  get providers(): Array<Pick<LoginProvider, 'id' | 'label' | 'kind'>> { return this.options.providers.map(({ id, label, kind }) => ({ id, label, kind })) }

  async load(): Promise<void> {
    await this.store.load()
    if (this.enabled && !this.store.users.length && !this.admins.length) this.bootstrapToken = newToken()
  }

  async setupOwner() {
    if (this.enabled || this.store.users.length || this.store.setupProvider || this.admins.length || this.allow.length) return undefined
    for (const space of await this.options.directory()) {
      const owner = space.members.find(member => member.role === 'owner' && claimable(member.id))
      if (owner) return { spaceId: space.spaceId, memberId: owner.id }
    }
  }

  restoreSetupProvider(provider: LoginProvider): void {
    if (!this.options.providers.some(row => row.id === provider.id)) this.options.providers.push(provider)
    if (this.store.users.length) this.bootstrapToken = undefined
  }

  async activateSetup(provider: LoginProvider, ref: SetupProviderRef, profile: LoginProfile, owner: { memberId: string; spaceId: string }, userAgent?: string): Promise<string> {
    const current = await this.setupOwner()
    if (current?.memberId !== owner.memberId || current.spaceId !== owner.spaceId || profile.provider !== provider.id) throw new Error('首个管理员已变化，请重新配置')
    const token = newToken(), now = this.now(), at = new Date(now).toISOString()
    // 认证配置与首个已验证账号一次落盘，不会出现登录已启用但没有管理员。
    await this.store.update(data => {
      if (this.enabled || data.users.length || data.setupProvider) throw new Error('Hub 已完成初始化')
      data.setupProvider = ref
      data.users.push({ ...this.publicSetupUser(profile, owner.memberId, at), admin: true, lastLoginAt: at })
      data.sessions.push({ id: randomBytes(6).toString('hex'), hash: tokenHash(token), userId: owner.memberId, createdAt: at,
        expiresAt: new Date(now + this.ttl).toISOString(), ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {}) })
    })
    this.restoreSetupProvider(provider)
    return token
  }

  private publicSetupUser(profile: LoginProfile, id: string, at: string): PlatformUser {
    return { id, name: profile.name, emails: profile.emails, identities: [this.identity(profile)], createdAt: at,
      ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}) }
  }

  /** 启动日志里打印的首个账号认领地址（相对路径）。 */
  get bootstrapPath(): string | undefined {
    return this.bootstrapToken && !this.store.users.length ? `/login?bootstrap=${this.bootstrapToken}` : undefined
  }

  async startLogin(providerId: string, input: { next?: string; redirectUri: string; link?: string; invite?: string; bootstrap?: string }): Promise<{ url: string; state: string }> {
    const provider = this.provider(providerId)
    this.prune()
    const state = newToken(), verifier = newToken(), nonce = newToken()
    this.pending.set(state, { provider: provider.id, verifier, nonce, redirectUri: input.redirectUri, next: safeNext(input.next), expires: this.now() + PENDING_MS,
      ...(input.link ? { link: input.link } : {}), ...(input.invite ? { invite: input.invite } : {}), ...(input.bootstrap ? { bootstrap: input.bootstrap } : {}) })
    return { state, url: await provider.authorizeUrl({ state, redirectUri: input.redirectUri, codeChallenge: challenge(verifier), nonce }) }
  }

  /** browserState 是登录开始时种在这个浏览器上的 cookie：防止别人把自己的授权码塞给你登录（login CSRF）。 */
  async finishLogin(providerId: string, input: { code?: string; state?: string; browserState?: string; userAgent?: string }): Promise<{ user: PlatformUser; token?: string; next: string }> {
    const pending = input.state ? this.pending.get(input.state) : undefined
    if (input.state) this.pending.delete(input.state)
    if (!pending || !input.code || !input.browserState || !safeEqual(input.browserState, input.state!) || pending.provider !== providerId || pending.expires < this.now()) {
      throw new AuthFlowError('state_invalid', '登录已过期或不是从这个浏览器发起的，请重新登录')
    }
    const provider = this.provider(providerId)
    let profile: LoginProfile
    try { profile = await provider.exchange({ code: input.code, redirectUri: pending.redirectUri, codeVerifier: pending.verifier, nonce: pending.nonce }) }
    catch (error) { throw new AuthFlowError('provider_error', `${provider.label} 登录失败：${(error as Error).message}`) }

    if (pending.link) return { user: await this.link(pending.link, provider, profile), next: pending.next }
    const existing = this.store.byIdentity(provider.id, profile.subject)
    const user = existing ? await this.refresh(existing, profile) : await this.register(provider, profile, pending)
    if (user.disabled) throw new AuthFlowError('disabled', '这个账号已被停用，请联系管理员')
    return { user, token: await this.createSession(user.id, input.userAgent), next: pending.next }
  }

  /** 请求里的会话令牌 → 用户；剩余有效期过半时顺延（滑动续期）。 */
  authenticate(token: string | undefined): { user: PlatformUser; session: PlatformSession } | undefined {
    if (!token) return undefined
    const hash = tokenHash(token)
    const session = this.store.sessions.find(item => safeEqual(item.hash, hash))
    if (!session || Date.parse(session.expiresAt) <= this.now()) return undefined
    const user = this.store.user(session.userId)
    if (!user || user.disabled) return undefined
    if (Date.parse(session.expiresAt) - this.now() < this.ttl / 2 && !this.renewing.has(session.id)) {
      const expiresAt = new Date(this.now() + this.ttl).toISOString()
      this.renewing.add(session.id)
      void this.store.update(data => { const item = data.sessions.find(row => row.id === session.id); if (item) item.expiresAt = expiresAt })
        .catch(() => undefined).finally(() => this.renewing.delete(session.id))
    }
    return { user, session }
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return
    const hash = tokenHash(token)
    await this.store.update(data => { data.sessions = data.sessions.filter(item => item.hash !== hash) })
  }

  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    return this.store.update(data => {
      const before = data.sessions.length
      data.sessions = data.sessions.filter(item => !(item.userId === userId && item.id === sessionId))
      return data.sessions.length < before
    })
  }

  async unlink(userId: string, provider: string, subject: string): Promise<PlatformUser> {
    return this.store.update(data => {
      const user = data.users.find(item => item.id === userId)!
      const rest = user.identities.filter(item => !(item.provider === provider && item.subject === subject))
      if (rest.length === user.identities.length) throw new AuthFlowError('unknown_provider', '没有这个登录方式')
      if (!rest.length) throw new AuthFlowError('last_identity', '至少要保留一种登录方式')
      user.identities = rest
      return user
    })
  }

  /** 管理员停用 / 恢复账号；停用时立即吊销它的所有会话。 */
  async setDisabled(userId: string, disabled: boolean): Promise<PlatformUser> {
    return this.store.update(data => {
      const user = data.users.find(item => item.id === userId)
      if (!user) throw new AuthFlowError('unknown_user', `没有账号 ${userId}`)
      if (disabled && user.admin && !data.users.some(item => item.id !== userId && item.admin && !item.disabled)) throw new AuthFlowError('last_admin', '不能停用最后一个管理员')
      if (disabled) {
        user.disabled = true
        data.sessions = data.sessions.filter(item => item.userId !== userId)
      } else delete user.disabled
      return user
    })
  }

  /** owner 给某个还没人认领的成员生成一次性邀请链接（7 天）。 */
  async createInvite(spaceId: string, memberId: string, createdBy: string): Promise<{ path: string; expiresAt: string }> {
    if (!claimable(memberId)) throw new AuthFlowError('invite_invalid', `成员 ${memberId} 不能作为登录账号（id 只能用字母、数字和 . _ @ : -，且不能是 web）`)
    if (this.store.user(memberId)) throw new AuthFlowError('invite_invalid', `成员 ${memberId} 已经有人认领，不需要邀请链接`)
    const token = newToken()
    const expiresAt = new Date(this.now() + INVITE_MS).toISOString()
    await this.store.update(data => {
      // 同一成员只留最新的一条
      data.invites = data.invites.filter(item => !(item.spaceId === spaceId && item.memberId === memberId && !item.usedBy) && Date.parse(item.expiresAt) > this.now())
      data.invites.push({ hash: tokenHash(token), spaceId, memberId, createdBy, createdAt: new Date(this.now()).toISOString(), expiresAt })
    })
    return { path: `/login?invite=${token}`, expiresAt }
  }

  publicUser(user: PlatformUser): PublicUser {
    return { id: user.id, name: user.name, admin: user.admin === true, ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}), ...(user.emails[0] ? { email: user.emails[0] } : {}) }
  }

  directory(): PublicUser[] {
    return this.store.users.filter(user => !user.disabled).map(user => this.publicUser(user))
  }

  private provider(id: string): LoginProvider {
    const provider = this.options.providers.find(item => item.id === id)
    if (!provider) throw new AuthFlowError('unknown_provider', `没有启用 ${id} 登录`)
    return provider
  }

  private prune(): void {
    for (const [state, item] of this.pending) if (item.expires < this.now()) this.pending.delete(state)
  }

  private async createSession(userId: string, userAgent?: string): Promise<string> {
    const token = newToken()
    const now = this.now()
    await this.store.update(data => {
      data.sessions = data.sessions.filter(item => Date.parse(item.expiresAt) > now)
      data.sessions.push({ id: randomBytes(6).toString('hex'), hash: tokenHash(token), userId, createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.ttl).toISOString(), ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {}) })
      const user = data.users.find(item => item.id === userId)
      if (user) user.lastLoginAt = new Date(now).toISOString()
    })
    return token
  }

  private async refresh(user: PlatformUser, profile: LoginProfile): Promise<PlatformUser> {
    return this.store.update(data => {
      const row = data.users.find(item => item.id === user.id)!
      row.emails = [...new Set([...row.emails, ...profile.emails])]
      if (profile.avatarUrl) row.avatarUrl = profile.avatarUrl
      const identity = row.identities.find(item => item.provider === profile.provider && item.subject === profile.subject)
      if (identity && profile.login) identity.login = profile.login
      return row
    })
  }

  private async link(userId: string, provider: LoginProvider, profile: LoginProfile): Promise<PlatformUser> {
    const owner = this.store.byIdentity(provider.id, profile.subject)
    if (owner && owner.id !== userId) throw new AuthFlowError('identity_taken', `这个 ${provider.label} 账号已经绑定在 ${owner.id} 上`)
    return this.store.update(data => {
      const user = data.users.find(item => item.id === userId)
      if (!user) throw new AuthFlowError('state_invalid', '当前账号不存在，请重新登录')
      if (!owner) user.identities.push(this.identity(profile))
      user.emails = [...new Set([...user.emails, ...profile.emails])]
      return user
    })
  }

  private identity(profile: LoginProfile) {
    return { provider: profile.provider, subject: profile.subject, linkedAt: new Date(this.now()).toISOString(),
      ...(profile.login ? { login: profile.login } : {}), ...(profile.tenant ? { tenant: profile.tenant } : {}) }
  }

  private async register(provider: LoginProvider, profile: LoginProfile, pending: PendingLogin): Promise<PlatformUser> {
    const spaces = await this.options.directory()
    const owned = (id: string) => Boolean(this.store.user(id))
    let claim: string | undefined
    let invite: PlatformInvite | undefined
    if (pending.invite) {
      const hash = tokenHash(pending.invite)
      invite = this.store.invites.find(item => safeEqual(item.hash, hash))
      const valid = invite && !invite.usedBy && Date.parse(invite.expiresAt) > this.now()
        && spaces.some(space => space.spaceId === invite!.spaceId && space.members.some(member => member.id === invite!.memberId))
      if (!valid || owned(invite!.memberId)) throw new AuthFlowError('invite_invalid', '邀请链接无效、已用过或已过期，请让空间 owner 重新生成')
      claim = invite!.memberId
    }
    claim ??= this.memberMatch(provider, profile, spaces, owned)
    const admin = matches(profile, provider, this.admins)
    const bootstrap = Boolean(pending.bootstrap && this.bootstrapToken && !this.store.users.length && safeEqual(pending.bootstrap, this.bootstrapToken))
    if (!claim && !admin && !bootstrap && !matches(profile, provider, this.allow)) {
      throw new AuthFlowError('not_invited', '这个账号还没有被邀请：请空间 owner 在成员里登记你的邮箱，或发给你一个邀请链接')
    }
    // 首个账号：和本机模式里"本机访问者 = 第一个空间的第一个 owner"一致
    if (!claim && bootstrap) claim = spaces.flatMap(space => space.members.filter(member => member.role === 'owner')).map(member => member.id).find(id => claimable(id) && !owned(id))
    const id = claim ?? this.freshId(profile, spaces)
    const user = await this.store.update(data => {
      if (data.users.some(item => item.id === id)) throw new AuthFlowError('identity_taken', `成员 ${id} 刚被别人认领了，请重新登录`)
      // 没配管理员名单时第一个账号就是管理员：不管他是凭邮箱、邀请还是首个账号链接进来的，Hub 都不能没人管
      const first = !this.admins.length && !data.users.length
      const row: PlatformUser = { id, name: profile.name, emails: profile.emails, identities: [this.identity(profile)],
        createdAt: new Date(this.now()).toISOString(), ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}), ...(admin || bootstrap || first ? { admin: true } : {}) }
      data.users.push(row)
      if (invite) {
        const used = data.invites.find(item => item.hash === invite!.hash)
        if (used) { used.usedBy = id; used.usedAt = new Date(this.now()).toISOString() }
      }
      return row
    })
    if (bootstrap) this.bootstrapToken = undefined
    return user
  }

  /** 有确证的成员匹配：确认过的邮箱 = 成员邮箱；或同一飞书应用的 open_id 在群绑定里。 */
  private memberMatch(provider: LoginProvider, profile: LoginProfile, spaces: SpaceMembers[], owned: (id: string) => boolean): string | undefined {
    const candidates: string[] = []
    if (provider.kind === 'feishu' && provider.appId && provider.appId === this.options.feishuBotAppId) {
      for (const space of spaces) for (const row of space.feishu ?? []) if (row.openId === profile.subject) candidates.push(row.memberId)
    }
    for (const space of spaces) for (const member of space.members) {
      if (member.email && profile.emails.includes(member.email.trim().toLowerCase())) candidates.push(member.id)
    }
    return candidates.find(id => claimable(id) && !owned(id))
  }

  private freshId(profile: LoginProfile, spaces: SpaceMembers[]): string {
    const taken = new Set([...this.store.users.map(user => user.id), ...spaces.flatMap(space => space.members.map(member => member.id)), ...RESERVED])
    const base = (profile.login ?? profile.emails[0]?.split('@')[0] ?? profile.name).toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+/g, '-').replace(/[-.]+$/, '').slice(0, 32) || 'user'
    if (!taken.has(base)) return base
    for (let index = 2; ; index++) if (!taken.has(`${base}-${index}`)) return `${base}-${index}`
  }
}
