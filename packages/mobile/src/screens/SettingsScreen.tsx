import React, { useCallback, useEffect, useState } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Bell, LogOut, Moon, Server, Smartphone, Sun, Trash2 } from 'lucide-react-native'
import type { MobileHubClient, MobileSessionInfo } from '../core/client'
import { enableMobilePush } from '../core/push'
import type { StoredConnection, ThemePreference } from '../core/storage'
import { RADIUS, SPACE } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'

interface Props {
  client: MobileHubClient
  connection: StoredConnection
  onDisconnect: () => void
}

export function SettingsScreen({ client, connection, onDisconnect }: Props) {
  const { palette, preference, setPreference } = useTheme()
  const [sessions, setSessions] = useState<MobileSessionInfo[]>([])
  const [refreshing, setRefreshing] = useState(true)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushHint, setPushHint] = useState<string>()
  const current = sessions.find(session => session.current)

  const load = useCallback(async () => {
    setRefreshing(true)
    try {
      setSessions(await client.mobileSessions())
    } catch {
      // 离线时保留当前界面
    } finally {
      setRefreshing(false)
    }
  }, [client])

  useEffect(() => {
    void load()
  }, [load])

  const togglePush = async (next: boolean) => {
    setPushBusy(true)
    setPushHint(undefined)
    try {
      const result = next ? await enableMobilePush(client) : { ok: true as const, ...await client.clearPushToken() }
      if (!result.ok) {
        setPushHint(result.reason)
        return
      }
      setSessions(list => list.map(session => session.id === result.session.id ? result.session : session))
      setPushHint(next ? '已开启推送（仅推送状态标题，不传输对话正文或代码）' : '已关闭推送')
    } catch (err) {
      setPushHint(`推送设置失败：${(err as Error).message}`)
    } finally {
      setPushBusy(false)
    }
  }

  const revokeOther = (session: MobileSessionInfo) => {
    Alert.alert('退出该手机', `吊销「${session.deviceName}」的登录凭证后，该手机需要重新扫码配对。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '吊销',
        style: 'destructive',
        onPress: () => {
          void client.revokeMobileSession(session.id).then(
            () => void load(),
            (err: Error) => Alert.alert('操作失败', err.message),
          )
        },
      },
    ])
  }

  const confirmLogout = () => {
    Alert.alert('退出并解绑当前 Hub', '将吊销本机凭证并清除钥匙串中的连接信息，之后可重新扫码连接。', [
      { text: '取消', style: 'cancel' },
      {
        text: '退出连接',
        style: 'destructive',
        onPress: () => {
          void client.logout().then(onDisconnect, (error: Error) => Alert.alert('退出失败', error.message))
        },
      },
    ])
  }

  const themes: Array<{ id: ThemePreference; label: string }> = [
    { id: 'system', label: '跟随系统' },
    { id: 'light', label: '浅色暖纸' },
    { id: 'dark', label: '深色石墨' },
  ]

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.paper }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <Text style={[styles.pageTitle, { color: palette.ink }]}>连接与设置</Text>
      </View>

      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { if (!pushBusy) void load() }} tintColor={palette.accent} />}
      >
        {/* 当前 Hub */}
        <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          <View style={styles.row}>
            <Server size={16} color={palette.ink2} />
            <Text style={[styles.cardTitle, { color: palette.ink }]}>当前连接的 Hub</Text>
          </View>
          <Text selectable style={[styles.mono, { color: palette.ink }]}>{connection.hubUrl}</Text>
          <Text style={{ fontSize: 12, color: palette.ink3 }}>
            身份：{connection.userName || connection.userId}（{connection.userId}） · 本机名：{connection.deviceName}
          </Text>
        </View>

        {/* 推送通知 */}
        <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          <View style={styles.switchRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
              <Bell size={16} color={palette.ink2} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.cardTitle, { color: palette.ink }]}>退后台推送提醒</Text>
                <Text style={{ fontSize: 12, color: palette.ink3, marginTop: 2 }}>
                  管家回复完成、出错或产生待审批提案时通知你（仅发状态，不传代码正文）
                </Text>
              </View>
            </View>
            <Switch
              value={current?.hasPush ?? false}
              disabled={pushBusy || refreshing || !current}
              onValueChange={(v) => void togglePush(v)}
              trackColor={{ false: palette.paperSunken, true: palette.accent }}
            />
          </View>
          {pushHint && <Text style={{ fontSize: 12, color: palette.ink2 }}>{pushHint}</Text>}
        </View>

        {/* 外观主题 */}
        <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          <View style={styles.row}>
            {palette.mode === 'dark' ? <Moon size={16} color={palette.ink2} /> : <Sun size={16} color={palette.ink2} />}
            <Text style={[styles.cardTitle, { color: palette.ink }]}>外观主题</Text>
          </View>
          <View style={styles.segRow}>
            {themes.map((item) => {
              const active = preference === item.id
              return (
                <Pressable
                  key={item.id}
                  onPress={() => setPreference(item.id)}
                  style={[
                    styles.segItem,
                    {
                      backgroundColor: active ? palette.ink : palette.paper,
                      borderColor: active ? palette.ink : palette.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: active ? palette.inkInverse : palette.ink2 }}>
                    {item.label}
                  </Text>
                </Pressable>
              )
            })}
          </View>
        </View>

        {/* 已配对手机列表 */}
        {sessions.length > 0 && (
          <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <View style={styles.row}>
              <Smartphone size={16} color={palette.ink2} />
              <Text style={[styles.cardTitle, { color: palette.ink }]}>已配对的手机（{sessions.length}）</Text>
            </View>
            <View style={styles.sessionList}>
              {sessions.map((s) => (
                <View key={s.id} style={[styles.sessionRow, { borderColor: palette.border, backgroundColor: palette.paper }]}>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 14, fontWeight: '600', color: palette.ink }}>{s.deviceName}</Text>
                      {s.current && (
                        <View style={[styles.curBadge, { backgroundColor: palette.accentSoft }]}>
                          <Text style={{ fontSize: 10, fontWeight: '700', color: palette.accent }}>本机</Text>
                        </View>
                      )}
                    </View>
                    <Text style={{ fontSize: 11, color: palette.ink3, marginTop: 2 }}>
                      {s.platform === 'ios' ? 'iPhone / iOS' : 'Android'}
                      {s.hasPush ? ' · 推送已开' : ''}
                    </Text>
                  </View>
                  {!s.current && (
                    <Pressable onPress={() => revokeOther(s)} style={styles.revokeBtn} accessibilityLabel="吊销该手机">
                      <Trash2 size={15} color={palette.failed} />
                    </Pressable>
                  )}
                </View>
              ))}
            </View>
          </View>
        )}

        {/* 退出解绑 */}
        <Pressable onPress={confirmLogout} style={[styles.logoutBtn, { borderColor: palette.failed, backgroundColor: palette.surface }]}>
          <LogOut size={16} color={palette.failed} />
          <Text style={{ color: palette.failed, fontSize: 14, fontWeight: '600' }}>退出并解绑当前 Hub</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: { paddingHorizontal: SPACE[4], paddingVertical: SPACE[3], borderBottomWidth: 1 },
  pageTitle: { fontSize: 18, fontWeight: '700' },
  scroll: { padding: SPACE[4], gap: SPACE[3], paddingBottom: SPACE[6] },
  card: { borderRadius: RADIUS.md, borderWidth: 1, padding: SPACE[4], gap: SPACE[2] },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3] },
  cardTitle: { fontSize: 14, fontWeight: '600' },
  mono: { fontSize: 13, fontFamily: 'Courier' },
  segRow: { flexDirection: 'row', gap: 8, marginTop: 4 },
  segItem: { flex: 1, height: 34, borderRadius: RADIUS.sm, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  sessionList: { gap: 8, marginTop: 4 },
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    gap: 8,
  },
  curBadge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: RADIUS.xs },
  revokeBtn: { padding: 6 },
  logoutBtn: {
    marginTop: SPACE[2],
    height: 46,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
})
