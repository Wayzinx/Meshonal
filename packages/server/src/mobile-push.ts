import type { MobileAuthService } from './mobile-auth.js'

/**
 * 手机端可选推送派发（docs/design/47）。
 * 隐私边界：推送载荷只含短标题、状态句与 threadId 路由键，绝不透传代码 Diff、路径或完整对话正文。
 */
export interface MobilePushNotification {
  kind: 'reply_done' | 'reply_error' | 'proposal_pending'
  threadId: string
  title: string
  body: string
  proposalId?: string
}

export interface MobilePushOptions {
  auth: MobileAuthService
  env?: NodeJS.ProcessEnv
  fetcher?: typeof fetch
  onError?: (error: unknown) => void
}

const DEFAULT_EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send'
/** 与 App 里创建的 Android 通知渠道一致（packages/mobile/src/core/push.ts），否则落到默认渠道不弹横幅。 */
const ANDROID_CHANNEL_ID = 'meshonal-default'
const EXPO_TOKEN_RE = /^(?:ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/

const sanitizeLine = (raw: string, max: number) => raw.replace(/\s+/g, ' ').trim().slice(0, max)

export function createMobilePushDispatcher(options: MobilePushOptions) {
  const env = options.env ?? process.env
  const enabled = (env.MESHONAL_MOBILE_PUSH ?? '').trim().toLowerCase() !== 'off'
  const customUrl = env.MESHONAL_MOBILE_PUSH_URL?.trim() || undefined
  const customToken = env.MESHONAL_MOBILE_PUSH_TOKEN?.trim() || undefined
  const fetcher = options.fetcher ?? globalThis.fetch

  async function notify(userId: string, event: MobilePushNotification): Promise<number> {
    if (!enabled || !fetcher) return 0
    const targets = options.auth.pushTargets(userId)
    if (!targets.length) return 0

    const title = sanitizeLine(event.title, 60) || 'Meshonal'
    const body = sanitizeLine(event.body, 120) || '有新动态'
    const data: Record<string, string> = {
      kind: event.kind,
      threadId: event.threadId,
      ...(event.proposalId ? { proposalId: event.proposalId } : {}),
    }

    let delivered = 0
    const expoMessages: Array<{ to: string; title: string; body: string; sound: 'default'; channelId: string; data: Record<string, string> }> = []
    const webhookTargets: Array<{ token: string; platform: string; provider: string; sessionId: string }> = []

    for (const target of targets) {
      if (target.push.provider === 'expo' && !customUrl) {
        if (!EXPO_TOKEN_RE.test(target.push.token)) continue
        expoMessages.push({ to: target.push.token, title, body, sound: 'default', channelId: ANDROID_CHANNEL_ID, data })
      } else if (customUrl) {
        webhookTargets.push({ token: target.push.token, platform: target.push.platform, provider: target.push.provider, sessionId: target.sessionId })
      }
    }

    if (expoMessages.length) {
      try {
        const res = await fetcher(DEFAULT_EXPO_PUSH_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(expoMessages),
          signal: AbortSignal.timeout(8_000),
        })
        if (res.ok) delivered += expoMessages.length
      } catch (error) {
        options.onError?.(error)
      }
    }

    if (customUrl && webhookTargets.length) {
      try {
        const res = await fetcher(customUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(customToken ? { authorization: `Bearer ${customToken}` } : {}),
          },
          body: JSON.stringify({ title, body, data, targets: webhookTargets }),
          signal: AbortSignal.timeout(8_000),
        })
        if (res.ok) delivered += webhookTargets.length
      } catch (error) {
        options.onError?.(error)
      }
    }

    return delivered
  }

  return { notify }
}
