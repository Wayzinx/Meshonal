import type {
  Proposal,
  ProposalDecisionRequest,
  StewardMessage,
  StewardPostRequest,
  StewardRuntimeChoice,
  StewardStreamEvent,
  StewardThread,
  StewardThreadPatch,
  UserDevice,
} from '@meshonal/core'
import { normalizeHubUrl } from './pairing'
import { openSseStream } from './sse'

export interface MobileSessionInfo {
  id: string
  userId: string
  deviceName: string
  platform: 'ios' | 'android'
  appVersion?: string
  createdAt: string
  expiresAt: string
  lastSeenAt: string
  hasPush: boolean
  pushProvider?: 'expo' | 'apns' | 'fcm'
  current?: boolean
}

export interface MobileUserInfo {
  id: string
  name?: string
  avatarUrl?: string
  admin?: boolean
}

export interface PairExchangeResponse {
  token: string
  session: MobileSessionInfo
  user: MobileUserInfo
  server: { version: string }
}

export interface HubIdentityInfo {
  mode: 'gateway' | 'local'
  id?: string
  mobile?: boolean
  account?: MobileUserInfo
}

export interface ThreadDetailResponse {
  thread: StewardThread
  messages: StewardMessage[]
  proposals: Proposal[]
}

export class MobileApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export interface MobileClientOptions {
  hubUrl: string
  token: string
  onUnauthorized?: () => void
}

/** 超时覆盖完整 JSON 响应。Hub 迁移后应更新配对地址，避免重定向转发配对码。 */
async function fetchJson(url: string, init: RequestInit, ms: number, onUnauthorized?: () => void): Promise<unknown> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, ms)
  try {
    const response = await fetch(url, { ...init, redirect: 'error', signal: controller.signal })
    if (response.status === 401) onUnauthorized?.()
    if (response.status === 204) return undefined
    const data: unknown = await response.json().catch(error => {
      if (controller.signal.aborted) throw error
      if (response.ok) throw new Error('Hub 未返回有效的 JSON，请核对连接地址')
      return undefined
    })
    if (!response.ok) {
      const message = (data as { error?: unknown } | undefined)?.error
      throw new MobileApiError(response.status, typeof message === 'string' ? message : `请求失败（HTTP ${response.status}）`)
    }
    return data
  } catch (error) {
    if (timedOut) throw new Error(`连接 Hub 超时（${ms / 1000} 秒），请确认手机能访问这个地址`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** 未配对时调用：用二维码里的一次性配对码向 Hub 兑换长期 Bearer 令牌。 */
export async function exchangeMobilePairing(input: {
  hubUrl: string
  code: string
  deviceName: string
  platform: 'ios' | 'android'
  appVersion?: string
}): Promise<PairExchangeResponse> {
  const base = normalizeHubUrl(input.hubUrl)
  const data = await fetchJson(`${base}/api/mobile/pair/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: input.code.trim(),
      deviceName: input.deviceName,
      platform: input.platform,
      ...(input.appVersion ? { appVersion: input.appVersion } : {}),
    }),
  }, 15_000)
  const result = data as Partial<PairExchangeResponse> | null
  if (typeof result?.token !== 'string' || !result.token.startsWith('mt_')
    || typeof result.session?.id !== 'string' || typeof result.user?.id !== 'string'
    || typeof result.session.deviceName !== 'string') {
    throw new Error('这个地址没有返回有效的 Meshonal 配对凭证')
  }
  return result as PairExchangeResponse
}

export class MobileHubClient {
  readonly hubUrl: string
  private readonly token: string
  private readonly onUnauthorized?: () => void

  constructor(options: MobileClientOptions) {
    this.hubUrl = normalizeHubUrl(options.hubUrl)
    this.token = options.token
    this.onUnauthorized = options.onUnauthorized
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const isWrite = method !== 'GET' && method !== 'HEAD'
    // 批准提案会同步执行步骤，给足时间
    return await fetchJson(`${this.hubUrl}${path}`, {
      method,
      headers: this.authHeaders(isWrite ? { 'content-type': 'application/json' } : undefined),
      body: isWrite ? JSON.stringify(body ?? {}) : undefined,
    }, 60_000, this.onUnauthorized) as T
  }

  identity(): Promise<HubIdentityInfo> {
    return this.request('GET', '/api/identity')
  }

  devices(): Promise<UserDevice[]> {
    return this.request('GET', '/api/me/devices')
  }

  runtimeChoices(): Promise<StewardRuntimeChoice[]> {
    return this.request('GET', '/api/steward/runtime-choices')
  }

  threads(opts?: { q?: string; archived?: boolean }): Promise<StewardThread[]> {
    const params = new URLSearchParams()
    if (opts?.q?.trim()) params.set('q', opts.q.trim())
    if (opts?.archived) params.set('archived', '1')
    const qs = params.toString()
    return this.request('GET', `/api/steward/threads${qs ? `?${qs}` : ''}`)
  }

  thread(id: string): Promise<ThreadDetailResponse> {
    return this.request('GET', `/api/steward/threads/${encodeURIComponent(id)}`)
  }

  createThread(body: StewardPostRequest): Promise<{ thread: StewardThread; message: StewardMessage }> {
    return this.request('POST', '/api/steward/threads', body)
  }

  postMessage(threadId: string, body: StewardPostRequest): Promise<StewardMessage> {
    return this.request('POST', `/api/steward/threads/${encodeURIComponent(threadId)}/messages`, body)
  }

  stopThread(threadId: string): Promise<{ stopped: boolean }> {
    return this.request('POST', `/api/steward/threads/${encodeURIComponent(threadId)}/stop`, {})
  }

  patchThread(threadId: string, patch: StewardThreadPatch): Promise<StewardThread> {
    return this.request('PATCH', `/api/steward/threads/${encodeURIComponent(threadId)}`, patch)
  }

  deleteThread(threadId: string): Promise<void> {
    return this.request('DELETE', `/api/steward/threads/${encodeURIComponent(threadId)}`)
  }

  approveProposal(id: string, body: ProposalDecisionRequest): Promise<Proposal> {
    return this.request('POST', `/api/steward/proposals/${encodeURIComponent(id)}/approve`, body)
  }

  rejectProposal(id: string, reason?: string): Promise<Proposal> {
    return this.request('POST', `/api/steward/proposals/${encodeURIComponent(id)}/reject`, reason ? { reason } : {})
  }

  undoProposal(id: string, reason?: string): Promise<Proposal> {
    return this.request('POST', `/api/steward/proposals/${encodeURIComponent(id)}/undo`, reason ? { reason } : {})
  }

  mobileSessions(): Promise<MobileSessionInfo[]> {
    return this.request<{ sessions: MobileSessionInfo[] }>('GET', '/api/mobile/sessions').then((r) => r.sessions)
  }

  revokeMobileSession(id: string): Promise<{ ok: true }> {
    return this.request('DELETE', `/api/mobile/sessions/${encodeURIComponent(id)}`, {})
  }

  registerPushToken(input: { token: string; platform: 'ios' | 'android'; provider?: 'expo' | 'apns' | 'fcm' }): Promise<{ session: MobileSessionInfo }> {
    return this.request('PUT', '/api/mobile/push-token', {
      token: input.token,
      platform: input.platform,
      provider: input.provider ?? 'expo',
    })
  }

  clearPushToken(): Promise<{ session: MobileSessionInfo }> {
    return this.request('DELETE', '/api/mobile/push-token', {})
  }

  logout(): Promise<{ ok: true }> {
    return this.request('POST', '/api/mobile/logout', {})
  }

  subscribeThread(
    threadId: string,
    onEvent: (event: StewardStreamEvent) => void,
    onStatus?: (status: 'connecting' | 'open' | 'reconnecting' | 'closed') => void,
    forceFetch?: boolean,
  ): () => void {
    return openSseStream<StewardStreamEvent>({
      url: `${this.hubUrl}/api/steward/threads/${encodeURIComponent(threadId)}/stream`,
      headers: this.authHeaders(),
      onEvent,
      onStatus,
      onAuthError: (status) => {
        if (status === 401) this.onUnauthorized?.()
      },
      forceFetch,
    })
  }
}
