import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import * as Haptics from 'expo-haptics'
import { SafeAreaView } from 'react-native-safe-area-context'
import { ArrowLeft, ArrowUp, ChevronDown, Cpu, Lock, Square } from 'lucide-react-native'
import type { Proposal, StewardMessage, StewardRuntime, StewardStreamEvent, StewardThread, UserDevice } from '@meshonal/core'
import { MobileApiError, type MobileHubClient } from '../core/client'
import { setForegroundThread } from '../core/push'
import { agentName, devicePath, dirMode, dirModeLabel, findTarget, talkBlocker } from '../core/talk'
import { applyStewardEvent, mergeThreadDetail, settleLocalMessage } from '../core/thread-reducer'
import { BeeMark, StatusDot } from '../components/BeeMark'
import { MessageBubble } from '../components/MessageBubble'
import { TalkPickerSheet } from '../components/TalkPickerSheet'
import { RADIUS, SPACE } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'

interface Props {
  client: MobileHubClient
  threadId?: string
  initialRuntime?: StewardRuntime | null
  /** undefined 表示设备列表还没加载成功，此时不判定设备会话被移除 */
  devices: UserDevice[] | undefined
  onThreadCreated: (thread: StewardThread) => void
  onBack: () => void
}

const STARTER_PROMPTS = [
  '汇总各个空间目前在跑和卡住的需求',
  '现在有哪些等我处理的审批或高风险项？',
  '帮我看看最近一次运行的交付状态',
]

export function ChatScreen({ client, threadId, initialRuntime, devices, onThreadCreated, onBack }: Props) {
  const { palette } = useTheme()
  const [thread, setThread] = useState<StewardThread>()
  const [messages, setMessages] = useState<StewardMessage[]>([])
  const [proposals, setProposals] = useState<Record<string, Proposal>>({})
  const [draftRuntime, setDraftRuntime] = useState<StewardRuntime | null>(initialRuntime ?? null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(Boolean(threadId))
  const [waiting, setWaiting] = useState(false)
  const [streamStatus, setStreamStatus] = useState<'connecting' | 'open' | 'reconnecting' | 'closed'>('closed')
  const [error, setError] = useState<string>()
  const [appActive, setAppActive] = useState(AppState.currentState !== 'background')
  const appActiveRef = useRef(appActive)

  const listRef = useRef<FlatList<StewardMessage>>(null)
  const createdIdRef = useRef<string | undefined>(undefined)
  const threadIdRef = useRef(threadId)
  threadIdRef.current = threadId
  const mountedRef = useRef(true)
  // 用户往上翻看历史时，流式增量不再把列表拽回底部
  const atBottomRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setForegroundThread(threadId)
    return () => setForegroundThread(undefined)
  }, [threadId])

  useEffect(() => {
    if (!threadId) setDraftRuntime(initialRuntime ?? null)
  }, [threadId, initialRuntime])

  /**
   * initial：首次打开，显示加载态；quiet：静默补拉，流里收到的提案状态更新，以本地为准；
   * refresh：回前台补拉，后台期间可能在电脑上批准过提案，以服务端为准。
   */
  const loadDetail = useCallback(async (id: string, mode: 'initial' | 'quiet' | 'refresh' = 'initial') => {
    if (mode === 'initial') setLoading(true)
    setError(undefined)
    try {
      const detail = await client.thread(id)
      if (!mountedRef.current || threadIdRef.current !== id) return
      const fresh = Object.fromEntries(detail.proposals.map((p) => [p.id, p]))
      setThread(detail.thread)
      setMessages((cur) => mergeThreadDetail(cur, detail.messages))
      setProposals((cur) => (mode === 'refresh' ? { ...cur, ...fresh } : { ...fresh, ...cur }))
      if (detail.messages.at(-1)?.role !== 'user') setWaiting(false)
    } catch (err) {
      if (mode === 'initial' && mountedRef.current) setError((err as Error).message)
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [client])

  // 加载已有会话详情
  useEffect(() => {
    if (!threadId) {
      setThread(undefined)
      setMessages([])
      setProposals({})
      setLoading(false)
      setError(undefined)
      return
    }
    const fresh = createdIdRef.current === threadId
    if (!fresh) {
      setThread(undefined)
      setMessages([])
      setProposals({})
      setWaiting(false)
    }
    void loadDetail(threadId, fresh ? 'quiet' : 'initial')
  }, [threadId, loadDetail])

  // 退到后台断流省电，回前台重连并补拉一次。iOS 拉下控制中心只是 inactive，不必断流
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        appActiveRef.current = false
        setAppActive(false)
        return
      }
      if (state !== 'active' || appActiveRef.current) return
      appActiveRef.current = true
      setAppActive(true)
      if (threadIdRef.current) void loadDetail(threadIdRef.current, 'refresh')
    })
    return () => sub.remove()
  }, [loadDetail])

  // 前台时订阅线程实时 SSE
  useEffect(() => {
    if (!threadId || !appActive) {
      setStreamStatus('closed')
      return
    }
    const onEvent = (ev: StewardStreamEvent) => {
      if ((ev.type === 'message' && ev.message.role !== 'user') || ev.type === 'error') setWaiting(false)
      if (ev.type === 'proposal') setProposals((cur) => ({ ...cur, [ev.proposal.id]: ev.proposal }))
      setMessages((cur) => applyStewardEvent(cur, ev))
    }
    return client.subscribeThread(threadId, onEvent, setStreamStatus)
  }, [client, threadId, appActive])

  // 兜底补拉缺失的提案实体
  const missingProposalKey = useMemo(
    () => [...new Set(messages.flatMap((m) => m.proposalIds ?? []))].filter((id) => !proposals[id]).sort().join(','),
    [messages, proposals],
  )
  useEffect(() => {
    if (!threadId || !missingProposalKey) return
    const timer = setTimeout(() => void loadDetail(threadId, 'quiet'), 180)
    return () => clearTimeout(timer)
  }, [threadId, missingProposalKey, loadDetail])

  const activeRuntime = threadId ? (thread?.runtime ?? null) : draftRuntime
  const blocker = useMemo(() => talkBlocker(activeRuntime, devices), [activeRuntime, devices])
  const streamingMsg = useMemo(() => messages.find((m) => m.status === 'streaming'), [messages])
  const isBusy = Boolean(streamingMsg) || waiting

  const sendText = async (rawText: string) => {
    const text = rawText.trim()
    if (!text || isBusy || blocker) return
    setInput('')
    if (Platform.OS !== 'web') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)

    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const localMsg: StewardMessage = {
      id: localId,
      threadId: threadId ?? '',
      role: 'user',
      at: new Date().toISOString(),
      text,
    }
    setMessages((cur) => [...cur, localMsg])
    setWaiting(true)
    atBottomRef.current = true
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60)

    try {
      if (!threadId) {
        const res = await client.createThread({ text, ...(draftRuntime ? { runtime: draftRuntime } : {}) })
        // 建会话期间用户已经返回列表：不要再把人拉回这个会话
        if (!mountedRef.current) return
        createdIdRef.current = res.thread.id
        setThread(res.thread)
        setMessages((cur) => settleLocalMessage(cur, localId, res.message))
        onThreadCreated(res.thread)
      } else {
        const saved = await client.postMessage(threadId, { text })
        setMessages((cur) => settleLocalMessage(cur, localId, saved))
      }
    } catch (err) {
      setWaiting(false)
      setMessages((cur) =>
        cur.map((m) => (m.id === localId ? { ...m, status: 'error', error: (err as Error).message } : m)),
      )
    }
  }

  const stopReply = async () => {
    if (!threadId) return
    if (Platform.OS !== 'web') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    try {
      const res = await client.stopThread(threadId)
      if (!res.stopped) void loadDetail(threadId, 'quiet')
    } catch (err) {
      Alert.alert('停止失败', (err as Error).message)
    } finally {
      setWaiting(false)
    }
  }

  // 批准后管家是否接着说取决于还有没有别的未决提案，交给流里的事件决定，不在这里置 waiting
  const handleApprove = async (proposal: Proposal, confirm?: string) => {
    try {
      const updated = await client.approveProposal(proposal.id, { hash: proposal.hash, ...(confirm ? { confirm } : {}) })
      setProposals((cur) => ({ ...cur, [updated.id]: updated }))
    } catch (err) {
      // 409：批准前基线已经变了，和 Web 一样把卡片标成过期
      if (err instanceof MobileApiError && err.status === 409) {
        setProposals((cur) => ({ ...cur, [proposal.id]: { ...proposal, status: 'stale', error: err.message } }))
      }
      throw err
    }
  }

  const handleReject = async (proposal: Proposal) => {
    const updated = await client.rejectProposal(proposal.id)
    setProposals((cur) => ({ ...cur, [updated.id]: updated }))
  }

  const handleUndo = async (proposal: Proposal) => {
    const updated = await client.undoProposal(proposal.id)
    setProposals((cur) => ({ ...cur, [updated.id]: updated }))
  }

  const target = findTarget(activeRuntime, devices)
  const pickerLabel = activeRuntime?.device
    ? `${agentName(activeRuntime.harness ?? '', target.agent)} · ${target.device?.displayName ?? activeRuntime.device}`
    : '个人管家'
  const modeSuffix = activeRuntime?.device && dirMode(activeRuntime) !== 'dir' ? ` · ${dirModeLabel(dirMode(activeRuntime))}` : ''
  const headerSubtitle = activeRuntime?.device ? `${devicePath(activeRuntime, devices)}${modeSuffix}` : '个人跨空间管家'

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.paper }]} edges={['top', 'bottom']}>
      {/* 顶栏 */}
      <View style={[styles.header, { borderBottomColor: palette.border, backgroundColor: palette.surface }]}>
        <Pressable onPress={onBack} style={styles.backBtn} accessibilityLabel="返回会话列表">
          <ArrowLeft size={20} color={palette.ink} />
        </Pressable>
        <View style={styles.headerMid}>
          <Text style={[styles.headerTitle, { color: palette.ink }]} numberOfLines={1}>
            {thread?.title || (activeRuntime?.device ? pickerLabel : '新对话')}
          </Text>
          <View style={styles.subRow}>
            {activeRuntime?.device && threadId && <Lock size={11} color={palette.ink3} />}
            <Text style={[styles.headerSub, { color: palette.ink3 }]} numberOfLines={1}>
              {headerSubtitle}
            </Text>
          </View>
        </View>
        {streamStatus === 'reconnecting' && (
          <View style={[styles.reconnPill, { backgroundColor: palette.waitingSoft }]}>
            <StatusDot tone="waiting" pulse size={6} />
            <Text style={{ fontSize: 11, color: palette.waiting, fontWeight: '600' }}>重连中</Text>
          </View>
        )}
      </View>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 12}
      >
        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator color={palette.accent} />
          </View>
        ) : error ? (
          <View style={styles.center}>
            <Text style={{ color: palette.failed, fontSize: 14, marginBottom: 10 }}>{error}</Text>
            {threadId && (
              <Pressable style={[styles.retryBtn, { backgroundColor: palette.ink }]} onPress={() => void loadDetail(threadId)}>
                <Text style={{ color: palette.inkInverse, fontSize: 13, fontWeight: '600' }}>重试</Text>
              </Pressable>
            )}
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.chatContent}
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={100}
            onScroll={({ nativeEvent: e }) => {
              atBottomRef.current = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 80
            }}
            onContentSizeChange={() => {
              if (messages.length > 0 && atBottomRef.current) listRef.current?.scrollToEnd({ animated: false })
            }}
            renderItem={({ item }) => (
              <MessageBubble
                message={item}
                runtime={activeRuntime ?? undefined}
                devices={devices ?? []}
                proposals={proposals}
                onApproveProposal={handleApprove}
                onRejectProposal={handleReject}
                onUndoProposal={handleUndo}
                onQuickAsk={(t) => void sendText(t)}
              />
            )}
            ListFooterComponent={
              waiting && !streamingMsg ? (
                <View style={[styles.waitingCard, { backgroundColor: palette.surface, borderColor: palette.border }]}>
                  <StatusDot tone="accent" pulse size={8} />
                  <Text style={{ fontSize: 13, color: palette.ink2 }}>
                    {activeRuntime?.device ? `正在将指令交给 ${pickerLabel}…` : '管家正在思考…'}
                  </Text>
                </View>
              ) : undefined
            }
            ListEmptyComponent={
              <View style={styles.emptyWrap}>
                <BeeMark size={40} />
                <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                  {activeRuntime?.device ? `和 ${pickerLabel} 对话` : '有什么要我做的？'}
                </Text>
                <Text style={[styles.emptyHint, { color: palette.ink2 }]}>
                  {activeRuntime?.device
                    ? '会话建好后会固定在这台设备、Agent 与目录上，支持多轮续聊与实时打断。'
                    : '你可以直接向个人管家提问，或点击下方「跟谁对话」切换到自己电脑上的 Claude Code / Codex。'}
                </Text>
                {!activeRuntime?.device && (
                  <View style={styles.starters}>
                    {STARTER_PROMPTS.map((prompt) => (
                      <Pressable
                        key={prompt}
                        onPress={() => void sendText(prompt)}
                        style={[styles.starterChip, { backgroundColor: palette.surface, borderColor: palette.border }]}
                      >
                        <Text style={{ fontSize: 13, color: palette.ink }}>{prompt}</Text>
                      </Pressable>
                    ))}
                  </View>
                )}
              </View>
            }
          />
        )}

        {/* 底部输入区 */}
        <View style={[styles.composerWrap, { backgroundColor: palette.surface, borderTopColor: palette.border }]}>
          {/* 阻塞提示（设备离线/未登录） */}
          {blocker && (
            <View style={[styles.blockerBar, { backgroundColor: palette.waitingSoft }]}>
              <Text style={{ fontSize: 12, color: palette.waiting }}>{blocker}</Text>
            </View>
          )}

          {/* 跟谁对话选择器：新建会话前可切换，设备会话建好后锁定显示 */}
          <View style={styles.targetBar}>
            {!threadId ? (
              <Pressable
                onPress={() => setPickerOpen(true)}
                style={[styles.targetChip, { backgroundColor: palette.paper, borderColor: palette.borderStrong }]}
              >
                {activeRuntime?.device ? <Cpu size={13} color={palette.accent} /> : <BeeMark size={15} />}
                <Text style={[styles.targetText, { color: palette.ink }]} numberOfLines={1}>
                  {pickerLabel}{modeSuffix}
                </Text>
                <ChevronDown size={14} color={palette.ink2} />
              </Pressable>
            ) : activeRuntime?.device ? (
              <View style={[styles.targetChip, { backgroundColor: palette.paperSunken, borderColor: palette.border }]}>
                <Lock size={12} color={palette.ink3} />
                <Text style={[styles.targetText, { color: palette.ink2 }]} numberOfLines={1}>
                  {headerSubtitle}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.inputRow}>
            <TextInput
              value={input}
              onChangeText={setInput}
              multiline
              maxLength={12000}
              editable={!blocker}
              placeholder={activeRuntime?.device ? `给 ${agentName(activeRuntime.harness ?? '', target.agent)} 发指令…` : '问管家，或让它帮你查进度…'}
              placeholderTextColor={palette.ink3}
              style={[styles.input, { color: palette.ink, backgroundColor: palette.paper, borderColor: palette.border }]}
            />
            {isBusy ? (
              <Pressable
                onPress={() => void stopReply()}
                style={[styles.sendBtn, { backgroundColor: palette.failed }]}
                accessibilityLabel="停止回复"
              >
                <Square size={15} color="#FFFFFF" fill="#FFFFFF" />
              </Pressable>
            ) : (
              <Pressable
                disabled={!input.trim() || Boolean(blocker)}
                onPress={() => void sendText(input)}
                style={[
                  styles.sendBtn,
                  {
                    backgroundColor: input.trim() && !blocker ? palette.ink : palette.paperSunken,
                  },
                ]}
                accessibilityLabel="发送消息"
              >
                <ArrowUp size={18} color={input.trim() && !blocker ? palette.inkInverse : palette.ink3} />
              </Pressable>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>

      <TalkPickerSheet
        visible={pickerOpen}
        devices={devices ?? []}
        value={draftRuntime}
        onChange={setDraftRuntime}
        onClose={() => setPickerOpen(false)}
      />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACE[2],
    paddingHorizontal: SPACE[3],
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  backBtn: { padding: 6 },
  headerMid: { flex: 1, gap: 1 },
  headerTitle: { fontSize: 15, fontWeight: '600' },
  subRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerSub: { fontSize: 11 },
  reconnPill: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: RADIUS.pill },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: SPACE[5] },
  retryBtn: { paddingHorizontal: 18, height: 38, borderRadius: RADIUS.sm, alignItems: 'center', justifyContent: 'center' },
  chatContent: { padding: SPACE[4], flexGrow: 1 },
  waitingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  emptyWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 32, gap: SPACE[2] },
  emptyTitle: { fontSize: 18, fontWeight: '700', marginTop: 4 },
  emptyHint: { fontSize: 13, lineHeight: 19, textAlign: 'center', maxWidth: 300 },
  starters: { width: '100%', gap: 8, marginTop: SPACE[3] },
  starterChip: { paddingHorizontal: 14, paddingVertical: 11, borderRadius: RADIUS.md, borderWidth: 1 },
  composerWrap: { borderTopWidth: 1, paddingHorizontal: SPACE[3], paddingTop: SPACE[2], paddingBottom: SPACE[2], gap: 8 },
  blockerBar: { paddingHorizontal: 10, paddingVertical: 7, borderRadius: RADIUS.sm },
  targetBar: { flexDirection: 'row', alignItems: 'center' },
  targetChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    maxWidth: '100%',
  },
  targetText: { fontSize: 12, fontWeight: '600', flexShrink: 1 },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: 120,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 9,
    fontSize: 15,
    lineHeight: 20,
  },
  sendBtn: { width: 40, height: 40, borderRadius: RADIUS.md, alignItems: 'center', justifyContent: 'center' },
})
