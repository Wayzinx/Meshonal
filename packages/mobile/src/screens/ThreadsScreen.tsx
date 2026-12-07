import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ActionSheetIOS,
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Cpu, Laptop, Pin, Plus, Search } from 'lucide-react-native'
import type { StewardRuntime, StewardThread, UserDevice } from '@meshonal/core'
import type { MobileHubClient } from '../core/client'
import { agentName, agentState, deviceAgents, deviceStatusText, findTarget, pickAgent } from '../core/talk'
import { BeeMark, StatusDot } from '../components/BeeMark'
import { RADIUS, SPACE } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'

interface Props {
  client: MobileHubClient
  devices: UserDevice[]
  onOpenThread: (threadId: string) => void
  onNewChat: (runtime?: StewardRuntime | null) => void
  onRefreshDevices: () => void
  refreshSignal: number
}

type FilterTab = 'all' | 'device' | 'archived'

function formatRelative(iso: string): string {
  const diff = Math.max(0, Date.now() - Date.parse(iso))
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} 天前`
  const d = new Date(iso)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

export function ThreadsScreen({ client, devices, onOpenThread, onNewChat, onRefreshDevices, refreshSignal }: Props) {
  const { palette } = useTheme()
  const [threads, setThreads] = useState<StewardThread[]>([])
  const [filter, setFilter] = useState<FilterTab>('all')
  const [query, setQuery] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string>()

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setRefreshing(true)
    setError(undefined)
    try {
      const list = await client.threads({ archived: filter === 'archived' })
      setThreads(list)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setRefreshing(false)
    }
  }, [client, filter])

  useEffect(() => {
    void load()
  }, [load, refreshSignal])

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return threads.filter((t) => {
      if (filter === 'device' && !t.runtime?.device) return false
      if (!q) return true
      return t.title.toLowerCase().includes(q) || (t.lastMessage ?? '').toLowerCase().includes(q)
    })
  }, [threads, filter, query])

  const onlineDevices = useMemo(() => devices.filter((d) => d.status === 'online'), [devices])

  const quickStartDevice = (device: UserDevice) => {
    const ready = deviceAgents(device).find((a) => agentState(device, a).ok)
    if (!ready) {
      Alert.alert(device.displayName, '这台设备上暂时没有已就绪的 Agent')
      return
    }
    onNewChat(pickAgent(device, ready.harness))
  }

  const manageThread = (thread: StewardThread) => {
    const pinLabel = thread.pinnedAt ? '取消置顶' : '置顶会话'
    const archiveLabel = thread.archivedAt ? '取消归档' : '归档会话'

    const act = (what: string, fn: () => Promise<unknown>) => {
      fn().then(
        () => void load(true),
        (err: Error) => Alert.alert(`${what}失败`, err.message),
      )
    }
    const doPin = () => act(pinLabel, () => client.patchThread(thread.id, { pinned: !thread.pinnedAt }))
    const doArchive = () => act(archiveLabel, () => client.patchThread(thread.id, { archived: !thread.archivedAt }))
    const doDelete = () => {
      Alert.alert('删除会话', `确认永久删除「${thread.title}」？`, [
        { text: '取消', style: 'cancel' },
        { text: '删除', style: 'destructive', onPress: () => act('删除会话', () => client.deleteThread(thread.id)) },
      ])
    }

    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: thread.title,
          options: [pinLabel, archiveLabel, '删除会话', '取消'],
          destructiveButtonIndex: 2,
          cancelButtonIndex: 3,
        },
        (idx) => {
          if (idx === 0) doPin()
          else if (idx === 1) doArchive()
          else if (idx === 2) doDelete()
        },
      )
    } else {
      // Android 的 Alert 最多三个按钮，取消靠点空白处或返回键
      Alert.alert(thread.title, '选择操作（点空白处取消）', [
        { text: pinLabel, onPress: doPin },
        { text: archiveLabel, onPress: doArchive },
        { text: '删除会话', style: 'destructive', onPress: doDelete },
      ], { cancelable: true })
    }
  }

  const renderItem = ({ item }: { item: StewardThread }) => {
    const isDevice = Boolean(item.runtime?.device)
    const target = findTarget(item.runtime, devices)
    const tag = isDevice
      ? `${agentName(item.runtime?.harness ?? '', target.agent)}${target.device ? ` · ${target.device.displayName}` : ''}`
      : '个人管家'
    const live = item.status === 'replying'
    const dotTone = live ? 'accent' : item.status === 'error' ? 'failed' : item.pendingProposals ? 'waiting' : 'stale'

    return (
      <Pressable
        onPress={() => onOpenThread(item.id)}
        onLongPress={() => manageThread(item)}
        style={[styles.threadCard, { backgroundColor: palette.surface, borderColor: palette.border }]}
      >
        <View style={styles.threadTop}>
          <View style={styles.threadTitleRow}>
            {item.pinnedAt && <Pin size={12} color={palette.accent} />}
            <Text style={[styles.threadTitle, { color: palette.ink }]} numberOfLines={1}>
              {item.title || '新对话'}
            </Text>
          </View>
          <Text style={[styles.threadTime, { color: palette.ink3 }]}>{formatRelative(item.updatedAt)}</Text>
        </View>

        {!!item.lastMessage && (
          <Text style={[styles.threadSnippet, { color: palette.ink2 }]} numberOfLines={2}>
            {item.lastMessage}
          </Text>
        )}

        <View style={styles.threadMeta}>
          <View style={[styles.tagPill, { backgroundColor: palette.paperSunken }]}>
            {isDevice ? <Cpu size={11} color={palette.ink2} /> : <BeeMark size={13} />}
            <Text style={[styles.tagText, { color: palette.ink2 }]} numberOfLines={1}>
              {tag}
            </Text>
          </View>

          <View style={styles.statusCluster}>
            {(live || item.status === 'error' || Boolean(item.pendingProposals)) && (
              <StatusDot tone={dotTone} pulse={live} size={7} />
            )}
            {live && <Text style={{ fontSize: 11, color: palette.accent, fontWeight: '600' }}>回复中</Text>}
            {!live && item.status === 'error' && <Text style={{ fontSize: 11, color: palette.failed }}>出错</Text>}
            {!!item.pendingProposals && (
              <View style={[styles.proposalBadge, { backgroundColor: palette.accentSoft }]}>
                <Text style={{ fontSize: 11, fontWeight: '600', color: palette.accent }}>{item.pendingProposals} 提案</Text>
              </View>
            )}
          </View>
        </View>
      </Pressable>
    )
  }

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.paper }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <View style={styles.brandRow}>
          <BeeMark size={24} />
          <Text style={[styles.pageTitle, { color: palette.ink }]}>管家与设备</Text>
        </View>
        <Pressable style={[styles.newBtn, { backgroundColor: palette.ink }]} onPress={() => onNewChat(null)}>
          <Plus size={15} color={palette.inkInverse} />
          <Text style={[styles.newBtnText, { color: palette.inkInverse }]}>新对话</Text>
        </Pressable>
      </View>

      <FlatList
        data={visible}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              onRefreshDevices()
              void load()
            }}
            tintColor={palette.accent}
          />
        }
        ListHeaderComponent={
          <View style={styles.listHead}>
            {/* 搜索与过滤 */}
            <View style={[styles.searchBox, { backgroundColor: palette.surface, borderColor: palette.border }]}>
              <Search size={15} color={palette.ink3} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="搜索会话标题或内容"
                placeholderTextColor={palette.ink3}
                style={[styles.searchInput, { color: palette.ink }]}
              />
            </View>

            <View style={styles.filterRow}>
              {(
                [
                  { id: 'all', label: '全部' },
                  { id: 'device', label: '设备会话' },
                  { id: 'archived', label: '已归档' },
                ] as const
              ).map((tab) => {
                const active = filter === tab.id
                return (
                  <Pressable
                    key={tab.id}
                    onPress={() => setFilter(tab.id)}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: active ? palette.ink : palette.surface,
                        borderColor: active ? palette.ink : palette.border,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: active ? palette.inkInverse : palette.ink2 }}>
                      {tab.label}
                    </Text>
                  </Pressable>
                )
              })}
            </View>

            {/* 在线电脑快捷栏 */}
            {onlineDevices.length > 0 && filter !== 'archived' && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.deviceStrip}>
                {onlineDevices.map((d) => (
                  <Pressable
                    key={d.id}
                    onPress={() => quickStartDevice(d)}
                    style={[styles.devicePill, { backgroundColor: palette.surface, borderColor: palette.border }]}
                  >
                    <StatusDot tone="success" pulse={Boolean(d.activeCount)} size={7} />
                    <Laptop size={13} color={palette.ink2} />
                    <Text style={{ fontSize: 12, fontWeight: '600', color: palette.ink }}>{d.displayName}</Text>
                    <Text style={{ fontSize: 11, color: palette.ink3 }}>{deviceStatusText(d)}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            )}

            {error && (
              <View style={[styles.errBanner, { backgroundColor: palette.failedSoft }]}>
                <Text style={{ color: palette.failed, fontSize: 13 }}>{error}</Text>
              </View>
            )}
          </View>
        }
        ListEmptyComponent={
          !refreshing ? (
            <View style={[styles.emptyCard, { backgroundColor: palette.surface, borderColor: palette.border }]}>
              <BeeMark size={34} />
              <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                {filter === 'archived' ? '还没有归档会话' : '开启第一段对话'}
              </Text>
              <Text style={[styles.emptySub, { color: palette.ink2 }]}>
                可以直接问个人管家跨空间进度与风险，或选中你的电脑和上面的 Claude Code / Codex 直接多轮协作。
              </Text>
              {filter !== 'archived' && (
                <Pressable style={[styles.newBtn, { backgroundColor: palette.ink, marginTop: 6 }]} onPress={() => onNewChat(null)}>
                  <Plus size={15} color={palette.inkInverse} />
                  <Text style={[styles.newBtnText, { color: palette.inkInverse }]}>开始新对话</Text>
                </Pressable>
              )}
            </View>
          ) : undefined
        }
      />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACE[4],
    paddingVertical: SPACE[3],
    borderBottomWidth: 1,
  },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pageTitle: { fontSize: 18, fontWeight: '700', letterSpacing: -0.2 },
  newBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 13,
    height: 34,
    borderRadius: RADIUS.sm,
  },
  newBtnText: { fontSize: 13, fontWeight: '600' },
  listContent: { padding: SPACE[4], gap: SPACE[3], paddingBottom: SPACE[6] },
  listHead: { gap: SPACE[3], marginBottom: SPACE[1] },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    height: 38,
    paddingHorizontal: 12,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
  },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 0 },
  filterRow: { flexDirection: 'row', gap: 8 },
  filterChip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: RADIUS.pill, borderWidth: 1 },
  deviceStrip: { gap: 8, paddingVertical: 2 },
  devicePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
  },
  errBanner: { padding: 10, borderRadius: RADIUS.sm },
  threadCard: { borderRadius: RADIUS.md, borderWidth: 1, padding: SPACE[3], gap: 7 },
  threadTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  threadTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 5, flex: 1 },
  threadTitle: { fontSize: 15, fontWeight: '600', flex: 1 },
  threadTime: { fontSize: 11 },
  threadSnippet: { fontSize: 13, lineHeight: 18 },
  threadMeta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 2 },
  tagPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: RADIUS.xs,
    maxWidth: '68%',
  },
  tagText: { fontSize: 11, fontWeight: '500' },
  statusCluster: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  proposalBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: RADIUS.xs },
  emptyCard: {
    marginTop: SPACE[4],
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: SPACE[6],
    alignItems: 'center',
    gap: SPACE[2],
  },
  emptyTitle: { fontSize: 16, fontWeight: '600', marginTop: 4 },
  emptySub: { fontSize: 13, lineHeight: 19, textAlign: 'center', maxWidth: 280 },
})
