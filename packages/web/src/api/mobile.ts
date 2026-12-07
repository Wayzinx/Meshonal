/**
 * 手机端配对与会话管理接口（docs/design/47）：/api/mobile/*。
 */
import { actingUserHeader } from '../lib/acting-user'

export interface MobilePairInfo {
  code: string
  expiresAt: string
  hubUrl: string
  qrUri: string
  userId: string
}

export interface MobileSessionSummary {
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

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const write = method !== 'GET'
  const res = await fetch(`/api/mobile${path}`, {
    method,
    cache: 'no-store',
    headers: {
      ...actingUserHeader(true),
      ...(write ? { 'content-type': 'application/json' } : {}),
    },
    body: write ? JSON.stringify(body ?? {}) : undefined,
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(data.error ?? `请求失败（HTTP ${res.status}）`)
  return data as T
}

export const createMobilePair = (hubUrl?: string) => call<MobilePairInfo>('POST', '/pair', hubUrl ? { hubUrl } : {})
export const listMobileSessions = () => call<{ sessions: MobileSessionSummary[] }>('GET', '/sessions').then(r => r.sessions)
export const revokeMobileSession = (id: string) => call<{ ok: true }>('DELETE', `/sessions/${encodeURIComponent(id)}`)
