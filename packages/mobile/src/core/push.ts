import { Platform } from 'react-native'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import * as Notifications from 'expo-notifications'
import type { MobileHubClient, MobileSessionInfo } from './client'

/**
 * 可选原生推送注册（iOS APNs / Android FCM via Expo Push，docs/design/47）：
 * 权限拒绝或模拟器环境平滑降级，不影响前台流式对话与回前台补拉。
 */

/** 正在前台看的会话：它的推送不再弹横幅，流式输出已经在屏幕上了。 */
let foregroundThreadId: string | undefined
export function setForegroundThread(threadId: string | undefined): void {
  foregroundThreadId = threadId
}

const threadOf = (data: unknown): string | undefined => {
  const id = (data as { threadId?: unknown } | undefined)?.threadId
  return typeof id === 'string' && id ? id : undefined
}

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const visible = !foregroundThreadId || threadOf(notification.request.content.data) !== foregroundThreadId
    return {
      shouldShowAlert: visible,
      shouldShowBanner: visible,
      shouldShowList: visible,
      shouldPlaySound: visible,
      shouldSetBadge: false,
    }
  },
})

/** Android 通知渠道 ID，服务端 Expo 推送也带同一个 channelId（mobile-push.ts）。 */
export const ANDROID_CHANNEL_ID = 'meshonal-default'

type PushRegistrationOutcome = { ok: true; session: MobileSessionInfo } | { ok: false; reason: string }

export async function enableMobilePush(client: MobileHubClient): Promise<PushRegistrationOutcome> {
  if (Platform.OS === 'web') return { ok: false, reason: 'Web 预览不支持原生系统推送' }
  if (!Device.isDevice) return { ok: false, reason: '模拟器无法接收系统推送，请在真机开启' }

  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL_ID, {
      name: 'Meshonal 回复与提案',
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 180, 120, 180],
      lightColor: '#D96B27',
    })
  }

  const existing = await Notifications.getPermissionsAsync()
  let status = existing.status
  if (status !== 'granted') {
    const asked = await Notifications.requestPermissionsAsync()
    status = asked.status
  }
  if (status !== 'granted') {
    return { ok: false, reason: '未授予通知权限，可在系统设置中重新开启' }
  }

  const projectId =
    (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId ??
    Constants.easConfig?.projectId
  if (!projectId) {
    return { ok: false, reason: '这个安装包没有绑定 EAS 项目，拿不到推送令牌：在 packages/mobile 运行 eas init 并配置推送凭据后重新打包' }
  }

  try {
    const pushToken = await Notifications.getExpoPushTokenAsync({ projectId })
    const { session } = await client.registerPushToken({
      token: pushToken.data,
      platform: Platform.OS === 'ios' ? 'ios' : 'android',
      provider: 'expo',
    })
    return { ok: true, session }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '获取推送令牌失败（请检查 EAS projectId 配置）' }
  }
}

export function subscribeNotificationTap(onThreadId: (threadId: string) => void): () => void {
  let active = true
  let lastOpen: string | undefined
  const open = (response: Notifications.NotificationResponse | null) => {
    const id = threadOf(response?.notification.request.content.data)
    const requestId = response?.notification.request.identifier
    if (!active || !id || requestId === lastOpen) return
    lastOpen = requestId
    onThreadId(id)
    void Notifications.clearLastNotificationResponseAsync().catch(() => undefined)
  }
  // 点通知冷启动时，监听器挂上之前那次点击只能从 last response 里取
  void Notifications.getLastNotificationResponseAsync().then(open, () => undefined)
  const sub = Notifications.addNotificationResponseReceivedListener(open)
  return () => { active = false; sub.remove() }
}
