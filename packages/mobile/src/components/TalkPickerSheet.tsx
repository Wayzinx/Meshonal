import React from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Check, Cpu, Folder, FolderGit2, Laptop, Lock, X } from 'lucide-react-native'
import type { StewardRuntime, UserDevice } from '@meshonal/core'
import {
  agentName,
  agentState,
  deviceAgents,
  deviceModelIds,
  deviceStatusText,
  dirMode,
  dirModeLabel,
  dirModes,
  dirShortName,
  findTarget,
  pickAgent,
  pickDir,
  type DirMode,
} from '../core/talk'
import { RADIUS, SPACE } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'
import { BeeMark, StatusDot } from './BeeMark'

interface Props {
  visible: boolean
  devices: UserDevice[]
  value: StewardRuntime | null
  onChange: (runtime: StewardRuntime | null) => void
  onClose: () => void
}

/**
 * 底部「跟谁对话」选择面板（docs/design/46 §4）：
 * 选择个人管家，或选择账号下某台电脑的 Agent、工作目录、工作方式（直接改 / 独立 worktree / 只读）与模型。
 */
export function TalkPickerSheet({ visible, devices, value, onChange, onClose }: Props) {
  const { palette } = useTheme()
  const target = findTarget(value, devices)
  const currentMode: DirMode = value ? dirMode(value) : 'dir'
  const models = target.agent ? deviceModelIds(target.agent) : []

  const selectSteward = () => {
    onChange(null)
    onClose()
  }

  const selectDeviceAgent = (device: UserDevice, harness: string) => {
    onChange(pickAgent(device, harness, value))
  }

  const selectDirectory = (dirId: string, mode?: DirMode) => {
    if (!value || !target.device) return
    const dir = target.device.dirs?.find((d) => d.id === dirId)
    if (!dir) return
    onChange(pickDir(value, dir, mode ?? currentMode))
  }

  const selectModel = (model?: string) => {
    if (!value) return
    const next: StewardRuntime = { ...value }
    delete next.effort
    if (model) next.model = model
    else delete next.model
    onChange(next)
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={[styles.backdrop, { backgroundColor: palette.scrim }]} onPress={onClose}>
        <Pressable
          style={[styles.sheet, { backgroundColor: palette.surface, borderColor: palette.border }]}
          onPress={(e) => e.stopPropagation()}
        >
          <View style={[styles.header, { borderBottomColor: palette.border }]}>
            <Text style={[styles.title, { color: palette.ink }]}>跟谁对话</Text>
            <Pressable onPress={onClose} style={styles.iconBtn} accessibilityLabel="关闭">
              <X size={20} color={palette.ink2} />
            </Pressable>
          </View>

          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            {/* 个人管家 */}
            <Pressable
              style={[
                styles.optionRow,
                {
                  borderColor: !value?.device ? palette.accent : palette.border,
                  backgroundColor: !value?.device ? palette.accentSoft : palette.paper,
                },
              ]}
              onPress={selectSteward}
            >
              <BeeMark size={26} />
              <View style={styles.optionText}>
                <Text style={[styles.optionTitle, { color: palette.ink }]}>个人管家</Text>
                <Text style={[styles.optionSub, { color: palette.ink2 }]}>跨空间查进度、处理风险与待确认提案</Text>
              </View>
              {!value?.device && <Check size={18} color={palette.accent} />}
            </Pressable>

            {/* 我的电脑与 Agent */}
            {devices.length > 0 ? (
              devices.map((device) => {
                const agents = deviceAgents(device)
                const dotTone = device.status === 'online' ? 'success' : device.status === 'pending' ? 'waiting' : 'stale'
                return (
                  <View key={device.id} style={styles.deviceGroup}>
                    <View style={styles.deviceHead}>
                      <Laptop size={14} color={palette.ink2} />
                      <Text style={[styles.deviceName, { color: palette.ink }]}>{device.displayName}</Text>
                      <StatusDot tone={dotTone} pulse={Boolean(device.activeCount)} size={7} />
                      <Text style={[styles.deviceStatus, { color: palette.ink3 }]}>{deviceStatusText(device)}</Text>
                    </View>
                    {agents.length ? (
                      <View style={styles.agentList}>
                        {agents.map((agent) => {
                          const st = agentState(device, agent)
                          const active = value?.device === device.id && value?.harness === agent.harness
                          return (
                            <Pressable
                              key={agent.harness}
                              disabled={!st.ok}
                              onPress={() => selectDeviceAgent(device, agent.harness)}
                              style={[
                                styles.agentChip,
                                {
                                  borderColor: active ? palette.accent : palette.border,
                                  backgroundColor: active ? palette.accentSoft : palette.paper,
                                  opacity: st.ok ? 1 : 0.48,
                                },
                              ]}
                            >
                              <Cpu size={14} color={active ? palette.accent : palette.ink2} />
                              <View style={{ flex: 1 }}>
                                <Text style={[styles.agentTitle, { color: palette.ink }]}>{agentName(agent.harness, agent)}</Text>
                                {st.note && <Text style={[styles.agentNote, { color: palette.ink3 }]}>{st.note}</Text>}
                              </View>
                              {active && <Check size={16} color={palette.accent} />}
                            </Pressable>
                          )
                        })}
                      </View>
                    ) : (
                      <Text style={[styles.emptyHint, { color: palette.ink3 }]}>该设备上未发现已安装的 Agent</Text>
                    )}
                  </View>
                )
              })
            ) : (
              <View style={[styles.emptyBox, { borderColor: palette.border, backgroundColor: palette.paper }]}>
                <Text style={[styles.emptyHint, { color: palette.ink2 }]}>
                  还没有配对电脑设备。在电脑端「我的设备」配对 Mac / Linux 后，这里就能直接选设备上的 Claude Code、Codex 对话。
                </Text>
              </View>
            )}

            {/* 已选设备 Agent 时：选择目录、工作方式与模型 */}
            {value?.device && target.device && (
              <View style={[styles.configCard, { borderColor: palette.border, backgroundColor: palette.paper }]}>
                <Text style={[styles.configLabel, { color: palette.ink2 }]}>工作目录与方式</Text>
                {target.device.dirs?.length ? (
                  <View style={styles.dirList}>
                    {target.device.dirs.map((dir) => {
                      const active = (target.dir?.id ?? target.device?.dirs?.[0]?.id) === dir.id
                      return (
                        <Pressable
                          key={dir.id}
                          onPress={() => selectDirectory(dir.id)}
                          style={[
                            styles.dirRow,
                            {
                              borderColor: active ? palette.ink : palette.border,
                              backgroundColor: active ? palette.surface : 'transparent',
                            },
                          ]}
                        >
                          {dir.git ? <FolderGit2 size={15} color={palette.ink2} /> : <Folder size={15} color={palette.ink2} />}
                          <View style={{ flex: 1 }}>
                            <Text style={[styles.dirName, { color: palette.ink }]}>{dirShortName(dir.label)}</Text>
                            <Text style={[styles.dirPath, { color: palette.ink3 }]} numberOfLines={1}>
                              {dir.label}
                            </Text>
                          </View>
                          {active && <Check size={16} color={palette.ink} />}
                        </Pressable>
                      )
                    })}
                  </View>
                ) : (
                  <Text style={[styles.emptyHint, { color: palette.ink3 }]}>设备使用默认项目目录</Text>
                )}

                {target.dir && (
                  <View style={styles.modeWrap}>
                    <View style={styles.modeRow}>
                      {dirModes(target.dir, value.harness).map((m) => {
                        const active = currentMode === m
                        return (
                          <Pressable
                            key={m}
                            onPress={() => selectDirectory(target.dir!.id, m)}
                            style={[
                              styles.modePill,
                              {
                                backgroundColor: active ? palette.ink : palette.surface,
                                borderColor: active ? palette.ink : palette.border,
                              },
                            ]}
                          >
                            {m === 'read' && <Lock size={12} color={active ? palette.inkInverse : palette.ink2} />}
                            <Text style={{ fontSize: 12, fontWeight: '600', color: active ? palette.inkInverse : palette.ink }}>
                              {dirModeLabel(m)}
                            </Text>
                          </Pressable>
                        )
                      })}
                    </View>
                    <Text style={[styles.modeExplain, { color: palette.ink3 }]}>
                      {currentMode === 'read'
                        ? '只读模式：Agent 仅可读取与搜索代码，禁止修改文件和执行命令。'
                        : currentMode === 'worktree'
                          ? '独立 worktree：在会话专用 Git worktree 中修改，不影响主工作区。'
                          : '直接改：在目录内直接修改文件并执行命令，不再逐条确认。'}
                    </Text>
                  </View>
                )}

                {models.length > 0 && (
                  <View style={styles.modelWrap}>
                    <Text style={[styles.configLabel, { color: palette.ink2 }]}>模型（可选）</Text>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.modelRow}>
                      <Pressable
                        onPress={() => selectModel(undefined)}
                        style={[
                          styles.modelChip,
                          {
                            borderColor: !value.model ? palette.ink : palette.border,
                            backgroundColor: !value.model ? palette.ink : palette.surface,
                          },
                        ]}
                      >
                        <Text style={{ fontSize: 12, color: !value.model ? palette.inkInverse : palette.ink }}>默认</Text>
                      </Pressable>
                      {models.map((m) => {
                        const active = value.model === m
                        return (
                          <Pressable
                            key={m}
                            onPress={() => selectModel(m)}
                            style={[
                              styles.modelChip,
                              {
                                borderColor: active ? palette.ink : palette.border,
                                backgroundColor: active ? palette.ink : palette.surface,
                              },
                            ]}
                          >
                            <Text style={{ fontSize: 12, color: active ? palette.inkInverse : palette.ink }}>{m}</Text>
                          </Pressable>
                        )
                      })}
                    </ScrollView>
                  </View>
                )}

                <Pressable style={[styles.confirmBtn, { backgroundColor: palette.ink }]} onPress={onClose}>
                  <Text style={[styles.confirmText, { color: palette.inkInverse }]}>使用此配置开始对话</Text>
                </Pressable>
              </View>
            )}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '84%',
    borderTopLeftRadius: RADIUS.lg,
    borderTopRightRadius: RADIUS.lg,
    borderTopWidth: 1,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACE[4],
    paddingVertical: SPACE[3],
    borderBottomWidth: 1,
  },
  title: { fontSize: 16, fontWeight: '600' },
  iconBtn: { padding: 4 },
  scroll: { flexGrow: 0 },
  scrollContent: { padding: SPACE[4], gap: SPACE[4], paddingBottom: SPACE[6] },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACE[3],
    padding: SPACE[3],
    borderRadius: RADIUS.md,
    borderWidth: 1,
  },
  optionText: { flex: 1, gap: 2 },
  optionTitle: { fontSize: 15, fontWeight: '600' },
  optionSub: { fontSize: 12 },
  deviceGroup: { gap: SPACE[2] },
  deviceHead: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 2 },
  deviceName: { fontSize: 13, fontWeight: '600' },
  deviceStatus: { fontSize: 12 },
  agentList: { gap: SPACE[2] },
  agentChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACE[2],
    paddingHorizontal: SPACE[3],
    paddingVertical: 10,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
  },
  agentTitle: { fontSize: 14, fontWeight: '500' },
  agentNote: { fontSize: 12, marginTop: 1 },
  emptyBox: { padding: SPACE[3], borderRadius: RADIUS.md, borderWidth: 1 },
  emptyHint: { fontSize: 13, lineHeight: 19 },
  configCard: { padding: SPACE[3], borderRadius: RADIUS.md, borderWidth: 1, gap: SPACE[3] },
  configLabel: { fontSize: 12, fontWeight: '600' },
  dirList: { gap: 6 },
  dirRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACE[2],
    paddingHorizontal: SPACE[3],
    paddingVertical: 9,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
  },
  dirName: { fontSize: 13, fontWeight: '600' },
  dirPath: { fontSize: 11, fontFamily: 'Courier' },
  modeWrap: { gap: 6 },
  modeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  modePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
  },
  modeExplain: { fontSize: 12, lineHeight: 17 },
  modelWrap: { gap: 6 },
  modelRow: { gap: 6 },
  modelChip: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: RADIUS.pill, borderWidth: 1 },
  confirmBtn: { height: 42, borderRadius: RADIUS.sm, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  confirmText: { fontSize: 14, fontWeight: '600' },
})
