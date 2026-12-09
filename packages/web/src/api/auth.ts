// 内置登录（docs/design/44）：/api/auth/*。登录页在没有登录、没有 DataSource 时也要能用，所以直接 fetch，不走 DataSource。

export type LoginProviderKind = 'github' | 'feishu' | 'google' | 'oidc' | 'wechat'

export interface LoginProviderInfo { id: string; label: string; kind: LoginProviderKind }

export interface AccountSummary { id: string; name: string; avatarUrl?: string; email?: string; admin: boolean }

export interface AuthConfig {
  enabled: boolean
  providers: LoginProviderInfo[]
  /** 还没有任何账号，正在等首个账号认领 */
  bootstrap: boolean
  user?: AccountSummary
}

export interface LinkedIdentity { provider: string; subject: string; login?: string; tenant?: string; linkedAt: string }
export interface LoginSession { id: string; createdAt: string; expiresAt: string; userAgent?: string; current: boolean }
export interface AccountDetail { user: AccountSummary; identities: LinkedIdentity[]; sessions: LoginSession[] }

/** 管理员看到的账号；普通成员只拿到 id / name / avatarUrl */
export interface HubUser extends Partial<AccountSummary> {
  id: string
  name: string
  disabled?: boolean
  emails?: string[]
  providers?: string[]
  lastLoginAt?: string
}

export interface MemberInvite { path: string; url: string; expiresAt: string }

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const write = method !== 'GET'
  const res = await fetch(`/api/auth${path}`, {
    method, cache: 'no-store',
    headers: write ? { 'content-type': 'application/json' } : undefined,
    body: write ? JSON.stringify(body ?? {}) : undefined,
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(data.error ?? `请求失败（HTTP ${res.status}）`)
  return data as T
}

export type SetupProvider = Exclude<LoginProviderKind, 'oidc'>
export interface HubLoginSetup {
  available: boolean
  enabled: boolean
  providers: LoginProviderInfo[]
  owner?: { spaceId: string; memberId: string }
  origin?: string
  localDirect?: boolean
  reuseFeishu?: boolean
  reason?: string
}
export interface HubLoginDraft {
  provider: SetupProvider
  code: string
  clientId?: string
  secret?: string
  region?: 'cn' | 'intl'
  reuseFeishu?: boolean
}
export const setupLogin = () => call<HubLoginSetup>('GET', '/setup')
export const generateSetupCode = () => call<{ code: string; origin: string }>('POST', '/setup/code', {})
export const startLoginSetup = (draft: HubLoginDraft) => call<{ url: string }>('POST', '/setup', draft)

export const authConfig = () => call<AuthConfig>('GET', '/config')
export const account = () => call<AccountDetail>('GET', '/me')
export const logout = () => call<{ ok: true }>('POST', '/logout')
export const linkLogin = (provider: string, next = '/account') => call<{ url: string }>('POST', `/link/${encodeURIComponent(provider)}`, { next })
export const unlinkLogin = (provider: string, subject: string) => call<AccountDetail>('DELETE', `/identities/${encodeURIComponent(provider)}/${encodeURIComponent(subject)}`)
export const revokeSession = (id: string) => call<{ ok: true }>('DELETE', `/sessions/${encodeURIComponent(id)}`)
export const createInvite = (spaceId: string, memberId: string) => call<MemberInvite>('POST', '/invites', { spaceId, memberId })
export const hubUsers = () => call<HubUser[]>('GET', '/users')
export const setUserDisabled = (id: string, disabled: boolean) => call<AccountSummary>('PATCH', `/users/${encodeURIComponent(id)}`, { disabled })

/** 发起登录：整页跳到登录方，回来后落在 next。 */
export function loginHref(provider: string, params: { next?: string; invite?: string; bootstrap?: string }): string {
  const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])))
  const qs = query.toString()
  return `/api/auth/login/${encodeURIComponent(provider)}${qs ? `?${qs}` : ''}`
}

/** 会话过期或被吊销：带着当前地址回登录页。 */
export function redirectToLogin(reason?: 'expired'): void {
  if (location.pathname === '/login') return
  const next = location.pathname + location.search
  location.assign(`/login?${new URLSearchParams({ next, ...(reason ? { reason } : {}) })}`)
}

export const PROVIDER_COLORS: Record<LoginProviderKind, string> = {
  github: '#24292f', feishu: '#3370ff', google: '#4285f4', oidc: 'var(--ink-2, #555)', wechat: '#07c160',
}
