import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, BackHandler, Pressable, StyleSheet, Text, View } from 'react-native'
import * as Linking from 'expo-linking'
import { StatusBar } from 'expo-status-bar'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Laptop, MessageSquare, Settings } from 'lucide-react-native'
import type { StewardRuntime, StewardThread, UserDevice } from '@meshonal/core'
import { MobileHubClient } from './core/client'
import { parsePairInput, type ParsedPairPayload } from './core/pairing'
import { subscribeNotificationTap } from './core/push'
import { clearStoredConnection, loadStoredConnection, saveStoredConnection, type StoredConnection } from './core/storage'
import { ChatScreen } from './screens/ChatScreen'
import { DevicesScreen } from './screens/DevicesScreen'
import { PairScreen } from './screens/PairScreen'
import { SettingsScreen } from './screens/SettingsScreen'
import { ThreadsScreen } from './screens/ThreadsScreen'
import { useTheme } from './theme/ThemeContext'

type TabId = 'threads' | 'devices' | 'settings'

interface ActiveChat {
  /** 每次从列表 / 通知打开都换一个 key，让 ChatScreen 重新挂载，不串上一个会话的状态 */
  key: number
  threadId?: string
  initialRuntime?: StewardRuntime | null
}

let chatSeq = 0

export function AppRoot() {
  const { palette } = useTheme()
  const insets = useSafeAreaInsets()
  const [booting, setBooting] = useState(true)
  const [connection, setConnection] = useState<StoredConnection | null>(null)
  const currentConnection = useRef<StoredConnection | null>(null)
  const [authNotice, setAuthNotice] = useState<string>()
  const [pendingPair, setPendingPair] = useState<ParsedPairPayload>()

  const [tab, setTab] = useState<TabId>('threads')
  const [chat, setChat] = useState<ActiveChat | null>(null)
  // undefined = 还没成功加载过；设备会话据此判断「设备已移除」，加载失败时不能当成空列表
  const [devices, setDevices] = useState<UserDevice[]>()
  const [devicesRefreshing, setDevicesRefreshing] = useState(false)
  const [refreshSignal, setRefreshSignal] = useState(0)
  const deviceRequest = useRef(0)

  const activateConnection = useCallback((next: StoredConnection | null) => {
    currentConnection.current = next
    setConnection(next)
    setDevices(undefined)
    setDevicesRefreshing(false)
  }, [])

  // 启动恢复 Keychain / Keystore 中的连接凭证 + 监听 meshonal://pair Deep Link
  useEffect(() => {
    void loadStoredConnection().then((saved) => {
      activateConnection(saved)
      setBooting(false)
    })
    void Linking.getInitialURL().then((url) => {
      if (!url) return
      const parsed = parsePairInput(url)
      if (parsed) setPendingPair(cur => cur ?? parsed)
    }).catch(() => undefined)
    // 外部链接只预填配对页、由用户确认后才连接；现有连接在新配对成功前保持不动
    const sub = Linking.addEventListener('url', ({ url }) => {
      const parsed = parsePairInput(url)
      if (parsed) setPendingPair(parsed)
    })
    return () => sub.remove()
  }, [activateConnection])

  // 点击系统推送通知直达对应会话
  useEffect(() => {
    return subscribeNotificationTap((threadId) => {
      setTab('threads')
      setChat({ key: ++chatSeq, threadId })
    })
  }, [])

  // Android 返回键：先退出会话 / 取消替换配对，再交给系统
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (pendingPair) return false
      if (chat) {
        setChat(null)
        setRefreshSignal((n) => n + 1)
        return true
      }
      return false
    })
    return () => sub.remove()
  }, [chat, pendingPair])

  const disconnect = useCallback((token: string, notice?: string) => {
    if (currentConnection.current?.token !== token) return
    setAuthNotice(notice)
    setChat(null)
    activateConnection(null)
    void clearStoredConnection(token).catch(() => {
      if (!currentConnection.current) setAuthNotice('无法清除保存在手机上的连接信息，请重新扫码配对。')
    })
  }, [activateConnection])

  const client = useMemo(
    () => connection ? new MobileHubClient({
      hubUrl: connection.hubUrl,
      token: connection.token,
      onUnauthorized: () => disconnect(connection.token, '当前手机会话已过期或已在电脑端退出，请重新扫码配对。'),
    }) : null,
    [connection, disconnect],
  )

  const refreshDevices = useCallback(async (quiet = false) => {
    if (!client) return
    const request = ++deviceRequest.current
    const isCurrent = () => currentConnection.current === connection && deviceRequest.current === request
    if (!quiet) setDevicesRefreshing(true)
    try {
      const list = await client.devices()
      if (isCurrent()) setDevices(list)
    } catch {
      // 离线或服务端未开账号设备时保持静默
    } finally {
      if (isCurrent()) setDevicesRefreshing(false)
    }
  }, [client, connection])

  useEffect(() => {
    if (!client) {
      setDevices(undefined)
      return
    }
    void refreshDevices(true)
    const timer = setInterval(() => void refreshDevices(true), 25_000)
    return () => clearInterval(timer)
  }, [client, refreshDevices])

  const handleConnected = async (next: StoredConnection) => {
    await saveStoredConnection(next)
    const previous = currentConnection.current
    activateConnection(next)
    setAuthNotice(undefined)
    setPendingPair(undefined)
    setTab('threads')
    setChat(null)
    if (previous) void new MobileHubClient({ hubUrl: previous.hubUrl, token: previous.token }).logout().catch(() => undefined)
  }

  const openNewChat = (runtime?: StewardRuntime | null) => {
    setChat({ key: ++chatSeq, threadId: undefined, initialRuntime: runtime ?? null })
  }

  // 新会话建好后沿用同一个 key：ChatScreen 不重挂，流式状态接着用
  if (booting) {
    return (
      <View style={[styles.boot, { backgroundColor: palette.paper }]}>
        <StatusBar style={palette.mode === 'dark' ? 'light' : 'dark'} />
        <ActivityIndicator color={palette.accent} />
      </View>
    )
  }

  if (!connection || !client || pendingPair) {
    return (
      <>
        <StatusBar style={palette.mode === 'dark' ? 'light' : 'dark'} />
        <PairScreen
          initialPair={pendingPair}
          notice={authNotice}
          replacing={connection?.hubUrl}
          onConnected={handleConnected}
          onCancel={connection ? () => setPendingPair(undefined) : undefined}
        />
      </>
    )
  }

  if (chat) {
    return (
      <>
        <StatusBar style={palette.mode === 'dark' ? 'light' : 'dark'} />
        <ChatScreen
          key={chat.key}
          client={client}
          threadId={chat.threadId}
          initialRuntime={chat.initialRuntime}
          devices={devices}
          onThreadCreated={(thread: StewardThread) => {
            setChat((cur) => cur?.key === chat.key ? { key: chat.key, threadId: thread.id } : cur)
            setRefreshSignal((n) => n + 1)
          }}
          onBack={() => {
            setChat(null)
            setRefreshSignal((n) => n + 1)
          }}
        />
      </>
    )
  }

  return (
    <View style={[styles.root, { backgroundColor: palette.paper }]}>
      <StatusBar style={palette.mode === 'dark' ? 'light' : 'dark'} />
      <View style={styles.body}>
        {tab === 'threads' && (
          <ThreadsScreen
            client={client}
            devices={devices ?? []}
            onOpenThread={(id) => setChat({ key: ++chatSeq, threadId: id })}
            onNewChat={openNewChat}
            onRefreshDevices={() => void refreshDevices(true)}
            refreshSignal={refreshSignal}
          />
        )}
        {tab === 'devices' && (
          <DevicesScreen
            devices={devices ?? []}
            refreshing={devicesRefreshing}
            onRefresh={() => void refreshDevices(false)}
            onStartChat={(runtime) => openNewChat(runtime)}
          />
        )}
        {tab === 'settings' && (
          <SettingsScreen
            client={client}
            connection={connection}
            onDisconnect={() => disconnect(connection.token)}
          />
        )}
      </View>

      {/* 底部控制导轨（3 Tab） */}
      <View
        style={[
          styles.tabBar,
          {
            backgroundColor: palette.rail,
            borderTopColor: palette.border,
            paddingBottom: Math.max(insets.bottom, 8),
          },
        ]}
      >
        {(
          [
            { id: 'threads', label: '会话', Icon: MessageSquare },
            { id: 'devices', label: '设备', Icon: Laptop },
            { id: 'settings', label: '设置', Icon: Settings },
          ] as const
        ).map(({ id, label, Icon }) => {
          const active = tab === id
          return (
            <Pressable key={id} onPress={() => setTab(id)} style={styles.tabItem}>
              {active && <View style={[styles.tabIndicator, { backgroundColor: palette.accent }]} />}
              <Icon size={20} color={active ? palette.ink : palette.ink3} />
              <Text style={[styles.tabLabel, { color: active ? palette.ink : palette.ink3, fontWeight: active ? '600' : '400' }]}>
                {label}
              </Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  boot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  root: { flex: 1 },
  body: { flex: 1 },
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    paddingTop: 8,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    position: 'relative',
  },
  tabIndicator: {
    position: 'absolute',
    top: -8,
    width: 24,
    height: 2,
    borderRadius: 1,
  },
  tabLabel: { fontSize: 11 },
})
