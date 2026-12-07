import React from 'react'
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Cpu, Folder, FolderGit2, Laptop, MessageSquarePlus } from 'lucide-react-native'
import type { StewardRuntime, UserDevice } from '@meshonal/core'
import { agentName, agentState, deviceAgents, deviceStatusText, dirShortName, pickAgent } from '../core/talk'
import { StatusDot } from '../components/BeeMark'
import { RADIUS, SPACE } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'

interface Props {
  devices: UserDevice[]
  refreshing: boolean
  onRefresh: () => void
  onStartChat: (runtime: StewardRuntime) => void
}

export function DevicesScreen({ devices, refreshing, onRefresh, onStartChat }: Props) {
  const { palette } = useTheme()

  const renderDevice = ({ item }: { item: UserDevice }) => {
    const agents = deviceAgents(item)
    const dotTone = item.status === 'online' ? 'success' : item.status === 'pending' ? 'waiting' : 'stale'
    return (
      <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
        <View style={styles.cardHead}>
          <View style={[styles.iconBox, { backgroundColor: palette.paperSunken }]}>
            <Laptop size={18} color={palette.ink} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.deviceName, { color: palette.ink }]}>{item.displayName}</Text>
            <Text style={[styles.deviceMeta, { color: palette.ink3 }]}>
              {item.platform === 'mac' ? 'macOS' : 'Linux'}
              {item.linkVersion ? ` · Link v${item.linkVersion}` : ''}
            </Text>
          </View>
          <View style={[styles.statusBadge, { backgroundColor: palette.paper }]}>
            <StatusDot tone={dotTone} pulse={Boolean(item.activeCount)} size={7} />
            <Text style={{ fontSize: 12, fontWeight: '600', color: palette.ink2 }}>{deviceStatusText(item)}</Text>
          </View>
        </View>

        {/* Agent 列表：点选可用的 Agent 直接开新对话 */}
        <View style={styles.section}>
          <Text style={[styles.secLabel, { color: palette.ink3 }]}>可用 Agent（点选立即对话）</Text>
          {agents.length ? (
            <View style={styles.agentGrid}>
              {agents.map((agent) => {
                const st = agentState(item, agent)
                return (
                  <Pressable
                    key={agent.harness}
                    disabled={!st.ok}
                    onPress={() => onStartChat(pickAgent(item, agent.harness))}
                    style={[
                      styles.agentRow,
                      {
                        borderColor: st.ok ? palette.borderStrong : palette.border,
                        backgroundColor: palette.paper,
                        opacity: st.ok ? 1 : 0.48,
                      },
                    ]}
                  >
                    <Cpu size={14} color={st.ok ? palette.ink : palette.ink3} />
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.agentTitle, { color: palette.ink }]}>{agentName(agent.harness, agent)}</Text>
                      {st.note && <Text style={{ fontSize: 11, color: palette.ink3 }}>{st.note}</Text>}
                    </View>
                    {st.ok && <MessageSquarePlus size={15} color={palette.accent} />}
                  </Pressable>
                )
              })}
            </View>
          ) : (
            <Text style={[styles.muted, { color: palette.ink3 }]}>尚未上报已安装的 Agent</Text>
          )}
        </View>

        {/* 允许访问的工作目录 */}
        {!!item.dirs?.length && (
          <View style={styles.section}>
            <Text style={[styles.secLabel, { color: palette.ink3 }]}>已授权目录（{item.dirs.length}）</Text>
            <View style={styles.dirWrap}>
              {item.dirs.map((dir) => (
                <View key={dir.id} style={[styles.dirChip, { backgroundColor: palette.paperSunken }]}>
                  {dir.git ? <FolderGit2 size={12} color={palette.ink2} /> : <Folder size={12} color={palette.ink2} />}
                  <Text style={{ fontSize: 12, color: palette.ink2 }}>{dirShortName(dir.label)}</Text>
                </View>
              ))}
            </View>
          </View>
        )}
      </View>
    )
  }

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.paper }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <Text style={[styles.pageTitle, { color: palette.ink }]}>我的电脑设备</Text>
        <Text style={{ fontSize: 12, color: palette.ink3 }}>{devices.length} 台</Text>
      </View>

      <FlatList
        data={devices}
        keyExtractor={(item) => item.id}
        renderItem={renderDevice}
        contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={palette.accent} />}
        ListEmptyComponent={
          <View style={[styles.empty, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Laptop size={30} color={palette.ink3} />
            <Text style={[styles.emptyTitle, { color: palette.ink }]}>还没有配对电脑</Text>
            <Text style={[styles.emptyBody, { color: palette.ink2 }]}>
              在电脑端 Web 控制台打开「我的设备 → 添加电脑」并运行 `meshonal-link.mjs`，你的 Mac 或 Linux 机器就会出现在这里。
            </Text>
          </View>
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
  pageTitle: { fontSize: 18, fontWeight: '700' },
  list: { padding: SPACE[4], gap: SPACE[3], paddingBottom: SPACE[6] },
  card: { borderRadius: RADIUS.md, borderWidth: 1, padding: SPACE[4], gap: SPACE[3] },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3] },
  iconBox: { width: 38, height: 38, borderRadius: RADIUS.sm, alignItems: 'center', justifyContent: 'center' },
  deviceName: { fontSize: 15, fontWeight: '600' },
  deviceMeta: { fontSize: 12, marginTop: 1 },
  statusBadge: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 5, borderRadius: RADIUS.pill },
  section: { gap: 8 },
  secLabel: { fontSize: 11, fontWeight: '600' },
  agentGrid: { gap: 8 },
  agentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
  },
  agentTitle: { fontSize: 14, fontWeight: '500' },
  muted: { fontSize: 12 },
  dirWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  dirChip: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 5, borderRadius: RADIUS.xs },
  empty: { marginTop: SPACE[5], borderRadius: RADIUS.md, borderWidth: 1, padding: SPACE[6], alignItems: 'center', gap: SPACE[2] },
  emptyTitle: { fontSize: 16, fontWeight: '600', marginTop: 4 },
  emptyBody: { fontSize: 13, lineHeight: 19, textAlign: 'center', maxWidth: 280 },
})
