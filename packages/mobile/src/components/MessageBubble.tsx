import React, { useMemo, useState } from 'react'
import { Alert, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  RotateCcw,
  Terminal,
  XCircle,
} from 'lucide-react-native'
import type { Proposal, StewardBlock, StewardMessage, StewardRuntime, StewardTone, StewardToolCall, UserDevice } from '@meshonal/core'
import { confirmTargetOf } from '../core/proposals'
import { agentName, findTarget } from '../core/talk'
import { RADIUS, SPACE, type ThemePalette } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'
import { BeeMark, StatusDot } from './BeeMark'

interface Props {
  message: StewardMessage
  runtime?: StewardRuntime
  devices: UserDevice[]
  proposals: Record<string, Proposal>
  onApproveProposal: (proposal: Proposal, confirm?: string) => Promise<void>
  onRejectProposal: (proposal: Proposal) => Promise<void>
  onUndoProposal: (proposal: Proposal) => Promise<void>
  onQuickAsk: (text: string) => void
}

function toneColors(tone: StewardTone | undefined, palette: ThemePalette): { fg: string; bg: string } {
  switch (tone) {
    case 'success': return { fg: palette.success, bg: palette.successSoft }
    case 'running': return { fg: palette.running, bg: palette.runningSoft }
    case 'failed': return { fg: palette.failed, bg: palette.failedSoft }
    case 'waiting': return { fg: palette.waiting, bg: palette.waitingSoft }
    case 'stale': return { fg: palette.stale, bg: palette.staleSoft }
    default: return { fg: palette.ink2, bg: palette.paperSunken }
  }
}

interface TextSegment {
  kind: 'text' | 'code'
  lang?: string
  content: string
}

/** 轻量代码围栏切分：保留代码块等宽排版与一键复制，不引入笨重渲染器。 */
function splitMarkdownSegments(raw: string): TextSegment[] {
  const segments: TextSegment[] = []
  const re = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g
  let last = 0
  for (const match of raw.matchAll(re)) {
    const idx = match.index ?? 0
    if (idx > last) segments.push({ kind: 'text', content: raw.slice(last, idx) })
    segments.push({ kind: 'code', lang: match[1] || undefined, content: match[2]!.replace(/\n$/, '') })
    last = idx + match[0].length
  }
  if (last < raw.length) segments.push({ kind: 'text', content: raw.slice(last) })
  return segments
}

function ToolRow({ tool, palette }: { tool: StewardToolCall; palette: ThemePalette }) {
  const [open, setOpen] = useState(false)
  const done = tool.ok !== undefined
  return (
    <Pressable
      onPress={() => setOpen((v) => !v)}
      style={[styles.toolRow, { borderColor: palette.border, backgroundColor: palette.paper }]}
    >
      <View style={styles.toolHead}>
        {done ? (
          tool.ok ? <CheckCircle2 size={14} color={palette.success} /> : <XCircle size={14} color={palette.failed} />
        ) : (
          <StatusDot tone="running" pulse size={7} />
        )}
        <Text style={[styles.toolTitle, { color: palette.ink }]} numberOfLines={1}>
          {tool.summary || tool.tool}
        </Text>
        {tool.ms !== undefined && <Text style={[styles.toolMs, { color: palette.ink3 }]}>{tool.ms}ms</Text>}
        {open ? <ChevronDown size={14} color={palette.ink3} /> : <ChevronRight size={14} color={palette.ink3} />}
      </View>
      {open && (
        <View style={[styles.toolBody, { borderTopColor: palette.border }]}>
          <Text style={[styles.toolMeta, { color: palette.ink3 }]}>工具：{tool.tool}</Text>
          {Object.keys(tool.input ?? {}).length > 0 && (
            <Text style={[styles.codeText, { color: palette.ink2, backgroundColor: palette.codeBg }]}>
              {JSON.stringify(tool.input, null, 2).slice(0, 800)}
            </Text>
          )}
          {tool.output !== undefined && (
            <Text style={[styles.codeText, { color: palette.ink2, backgroundColor: palette.codeBg }]}>
              {(typeof tool.output === 'string' ? tool.output : JSON.stringify(tool.output, null, 2)).slice(0, 1200)}
            </Text>
          )}
        </View>
      )}
    </Pressable>
  )
}

function BlockView({ block, palette, onQuickAsk }: { block: StewardBlock; palette: ThemePalette; onQuickAsk: (t: string) => void }) {
  if (block.type === 'callout') {
    const c = toneColors(block.tone, palette)
    return (
      <View style={[styles.blockCard, { backgroundColor: c.bg, borderColor: palette.border }]}>
        <Text style={[styles.blockTitle, { color: c.fg }]}>{block.title}</Text>
        {block.body && <Text style={[styles.blockText, { color: palette.ink }]}>{block.body}</Text>}
      </View>
    )
  }
  if (block.type === 'stats') {
    return (
      <View style={[styles.blockCard, { backgroundColor: palette.paper, borderColor: palette.border }]}>
        {block.title && <Text style={[styles.blockTitle, { color: palette.ink2 }]}>{block.title}</Text>}
        <View style={styles.statsGrid}>
          {block.items.map((item, idx) => {
            const c = toneColors(item.tone, palette)
            return (
              <View key={idx} style={[styles.statCell, { backgroundColor: palette.surface, borderColor: palette.border }]}>
                <Text style={[styles.statLabel, { color: palette.ink3 }]} numberOfLines={1}>{item.label}</Text>
                <Text style={[styles.statValue, { color: item.tone ? c.fg : palette.ink }]}>
                  {item.value}{item.unit ?? ''}
                </Text>
                {item.hint && <Text style={[styles.statHint, { color: palette.ink3 }]} numberOfLines={1}>{item.hint}</Text>}
              </View>
            )
          })}
        </View>
      </View>
    )
  }
  if (block.type === 'checklist') {
    return (
      <View style={[styles.blockCard, { backgroundColor: palette.paper, borderColor: palette.border }]}>
        {block.title && <Text style={[styles.blockTitle, { color: palette.ink2 }]}>{block.title}</Text>}
        {block.items.map((item, idx) => (
          <View key={idx} style={styles.checkRow}>
            <Text style={{ color: item.done ? palette.success : palette.ink3, fontWeight: '700' }}>{item.done ? '✓' : '○'}</Text>
            <View style={{ flex: 1 }}>
              <Text style={[styles.blockText, { color: palette.ink }]}>{item.label}</Text>
              {item.hint && <Text style={[styles.statHint, { color: palette.ink3 }]}>{item.hint}</Text>}
            </View>
          </View>
        ))}
      </View>
    )
  }
  if (block.type === 'actions') {
    const askItems = block.items.filter((a): a is Extract<typeof a, { kind: 'ask' }> => a.kind === 'ask')
    if (!askItems.length) return null
    return (
      <View style={styles.actionsWrap}>
        {askItems.map((action, idx) => (
          <Pressable
            key={idx}
            onPress={() => onQuickAsk(action.text)}
            style={[
              styles.actionBtn,
              {
                backgroundColor: action.primary ? palette.ink : palette.paper,
                borderColor: action.primary ? palette.ink : palette.border,
              },
            ]}
          >
            <Text style={{ fontSize: 13, fontWeight: '500', color: action.primary ? palette.inkInverse : palette.ink }}>
              {action.label}
            </Text>
          </Pressable>
        ))}
      </View>
    )
  }
  if (block.type === 'entity') {
    const c = toneColors(block.snapshot.tone, palette)
    return (
      <View style={[styles.blockCard, { backgroundColor: palette.paper, borderColor: palette.border }]}>
        <View style={styles.entityHead}>
          <Text style={[styles.blockTitle, { color: palette.ink, flex: 1 }]}>{block.snapshot.title}</Text>
          <View style={[styles.badge, { backgroundColor: c.bg }]}>
            <Text style={[styles.badgeText, { color: c.fg }]}>{block.snapshot.status}</Text>
          </View>
        </View>
        {block.snapshot.summary && <Text style={[styles.blockText, { color: palette.ink2 }]}>{block.snapshot.summary}</Text>}
      </View>
    )
  }
  return null
}

function ProposalCard({
  proposal,
  palette,
  onApprove,
  onReject,
  onUndo,
}: {
  proposal: Proposal
  palette: ThemePalette
  onApprove: (p: Proposal, confirm?: string) => Promise<void>
  onReject: (p: Proposal) => Promise<void>
  onUndo: (p: Proposal) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [showPreview, setShowPreview] = useState(false)

  const riskColor =
    proposal.risk === 'high' ? palette.failed : proposal.risk === 'medium' ? palette.waiting : palette.success
  const statusLabel: Record<Proposal['status'], string> = {
    pending: '待你决定',
    applied: '已执行',
    rejected: '已拒绝',
    failed: '执行失败',
    reverted: '已撤销',
    stale: '已过期',
  }

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    try {
      await fn()
      if (Platform.OS !== 'web') void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    } catch (error) {
      Alert.alert('操作未完成', (error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const canUndo = proposal.status === 'applied' && Boolean(proposal.undoUntil && Date.parse(proposal.undoUntil) > Date.now())
  const confirmTarget = proposal.status === 'pending' ? confirmTargetOf(proposal) : undefined
  const confirmed = !confirmTarget || confirmText.trim() === confirmTarget

  return (
    <View style={[styles.proposalCard, { borderColor: proposal.status === 'pending' ? palette.accent : palette.border, backgroundColor: palette.paper }]}>
      <View style={styles.proposalHead}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[styles.proposalTitle, { color: palette.ink }]}>{proposal.title}</Text>
          <Text style={[styles.proposalSub, { color: palette.ink2 }]}>{proposal.summary}</Text>
        </View>
        <View style={[styles.badge, { backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border }]}>
          <Text style={[styles.badgeText, { color: proposal.status === 'pending' ? riskColor : palette.ink2 }]}>
            {statusLabel[proposal.status]}
          </Text>
        </View>
      </View>

      {!!proposal.previews?.length && (
        <Pressable onPress={() => setShowPreview((v) => !v)} style={styles.previewToggle}>
          {showPreview ? <ChevronDown size={14} color={palette.ink3} /> : <ChevronRight size={14} color={palette.ink3} />}
          <Text style={{ fontSize: 12, color: palette.ink2 }}>
            {showPreview ? '收起变更预览' : `查看 ${proposal.previews.length} 步变更预览`}
          </Text>
        </Pressable>
      )}

      {showPreview &&
        proposal.previews?.map((prev, idx) => (
          <View key={idx} style={[styles.previewBox, { backgroundColor: palette.codeBg }]}>
            <Text style={[styles.toolMeta, { color: palette.ink }]}>{prev.title}</Text>
            <Text style={[styles.codeText, { color: palette.ink2 }]}>{prev.body.slice(0, 1200)}</Text>
          </View>
        ))}

      {proposal.status === 'pending' && (
        <View style={styles.proposalActionsWrap}>
          {confirmTarget && (
            <>
              <Text style={{ fontSize: 12, color: palette.ink2 }}>
                {proposal.risk === 'high' ? '高风险' : '删除类'}操作，输入 <Text style={[styles.codeText, { color: palette.ink }]}>{confirmTarget}</Text> 确认后才能批准
              </Text>
              <TextInput
                value={confirmText}
                onChangeText={setConfirmText}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={confirmTarget}
                placeholderTextColor={palette.ink3}
                style={[styles.confirmInput, { borderColor: palette.borderStrong, color: palette.ink, backgroundColor: palette.surface }]}
              />
            </>
          )}
          <View style={styles.proposalBtnRow}>
            <Pressable
              disabled={busy || !confirmed}
              onPress={() => void run(() => onApprove(proposal, confirmTarget ? confirmText.trim() : undefined))}
              style={[styles.primarySmBtn, { backgroundColor: palette.ink, opacity: busy || !confirmed ? 0.5 : 1 }]}
            >
              <Check size={14} color={palette.inkInverse} />
              <Text style={{ color: palette.inkInverse, fontSize: 13, fontWeight: '600' }}>批准执行</Text>
            </Pressable>
            <Pressable
              disabled={busy}
              onPress={() => void run(() => onReject(proposal))}
              style={[styles.ghostSmBtn, { borderColor: palette.borderStrong, opacity: busy ? 0.5 : 1 }]}
            >
              <Text style={{ color: palette.ink2, fontSize: 13, fontWeight: '500' }}>拒绝</Text>
            </Pressable>
          </View>
        </View>
      )}

      {canUndo && (
        <Pressable
          disabled={busy}
          onPress={() => void run(() => onUndo(proposal))}
          style={[styles.ghostSmBtn, { borderColor: palette.borderStrong, alignSelf: 'flex-start' }]}
        >
          <RotateCcw size={13} color={palette.ink2} />
          <Text style={{ color: palette.ink2, fontSize: 12 }}>撤销本次变更</Text>
        </Pressable>
      )}

      {proposal.error && <Text style={{ color: palette.failed, fontSize: 12 }}>{proposal.error}</Text>}
    </View>
  )
}

export function MessageBubble({
  message,
  runtime,
  devices,
  proposals,
  onApproveProposal,
  onRejectProposal,
  onUndoProposal,
  onQuickAsk,
}: Props) {
  const { palette } = useTheme()
  const [thinkingOpen, setThinkingOpen] = useState(false)
  const [copied, setCopied] = useState(false)

  const segments = useMemo(() => splitMarkdownSegments(message.text || ''), [message.text])
  const target = useMemo(() => findTarget(runtime, devices), [runtime, devices])

  const copyText = async (text: string) => {
    await Clipboard.setStringAsync(text)
    if (Platform.OS !== 'web') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  if (message.role === 'user') {
    return (
      <View style={styles.userWrap}>
        <Pressable
          onLongPress={() => void copyText(message.text)}
          style={[styles.userBubble, { backgroundColor: palette.userBubble }]}
        >
          <Text style={[styles.userText, { color: palette.userBubbleText }]}>{message.text}</Text>
        </Pressable>
        {message.status === 'error' && (
          <Text style={[styles.userErr, { color: palette.failed }]}>{message.error || '发送失败'}</Text>
        )}
      </View>
    )
  }

  // 系统消息（提案执行回执、交接标记）只占一行；提案卡已经挂在管家那条回复上，这里不再重复
  if (message.role === 'system') {
    const failed = (message.proposalIds ?? []).some((id) => proposals[id]?.results?.some((r) => !r.ok))
    return (
      <View style={styles.systemRow}>
        {failed ? <XCircle size={13} color={palette.failed} /> : <CheckCircle2 size={13} color={palette.ink3} />}
        <Text style={[styles.systemText, { color: failed ? palette.failed : palette.ink3 }]}>{message.text}</Text>
      </View>
    )
  }

  const isDevice = Boolean(runtime?.device)
  const authorLabel = isDevice
    ? `${agentName(runtime?.harness ?? '', target.agent)}${target.device ? ` · ${target.device.displayName}` : ''}`
    : '个人管家'
  const streaming = message.status === 'streaming'
  const linkedProposals = (message.proposalIds ?? []).map((id) => proposals[id]).filter((p): p is Proposal => Boolean(p))

  return (
    <View style={[styles.replyCard, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <View style={styles.replyHead}>
        {isDevice ? (
          <View style={[styles.agentBadge, { backgroundColor: palette.paperSunken }]}>
            <Cpu size={14} color={palette.ink} />
          </View>
        ) : (
          <BeeMark size={22} />
        )}
        <Text style={[styles.authorName, { color: palette.ink }]} numberOfLines={1}>
          {authorLabel}
        </Text>
        {streaming && (
          <View style={styles.liveChip}>
            <StatusDot tone="accent" pulse size={7} />
            <Text style={{ fontSize: 11, color: palette.accent, fontWeight: '600' }}>回复中</Text>
          </View>
        )}
        {message.status === 'stopped' && (
          <Text style={{ fontSize: 11, color: palette.ink3 }}>已停止</Text>
        )}
        {!streaming && message.durationMs !== undefined && (
          <Text style={{ fontSize: 11, color: palette.ink3 }}>{(message.durationMs / 1000).toFixed(1)}s</Text>
        )}
      </View>

      {/* 思考摘要 */}
      {!!message.thinking && (
        <Pressable
          onPress={() => setThinkingOpen((v) => !v)}
          style={[styles.thinkingBox, { borderColor: palette.border, backgroundColor: palette.paper }]}
        >
          <View style={styles.thinkingHead}>
            {thinkingOpen ? <ChevronDown size={14} color={palette.ink3} /> : <ChevronRight size={14} color={palette.ink3} />}
            <Text style={{ fontSize: 12, color: palette.ink2, fontWeight: '500' }}>思考摘要</Text>
          </View>
          {thinkingOpen && <Text style={[styles.thinkingText, { color: palette.ink2 }]}>{message.thinking}</Text>}
        </Pressable>
      )}

      {/* 工具动作行 */}
      {!!message.tools?.length && (
        <View style={styles.toolsWrap}>
          {message.tools.map((tool) => (
            <ToolRow key={tool.id} tool={tool} palette={palette} />
          ))}
        </View>
      )}

      {/* 正文（含代码块） */}
      {!!message.text && (
        <View style={styles.bodyWrap}>
          {segments.map((seg, idx) =>
            seg.kind === 'code' ? (
              <View key={idx} style={[styles.codeBlock, { backgroundColor: palette.codeBg, borderColor: palette.border }]}>
                <View style={styles.codeHead}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                    <Terminal size={12} color={palette.ink3} />
                    <Text style={{ fontSize: 11, color: palette.ink3 }}>{seg.lang || 'code'}</Text>
                  </View>
                  <Pressable onPress={() => void copyText(seg.content)} style={styles.copyMini}>
                    <Copy size={12} color={palette.ink2} />
                    <Text style={{ fontSize: 11, color: palette.ink2 }}>复制</Text>
                  </Pressable>
                </View>
                <Text selectable style={[styles.codeBlockText, { color: palette.ink }]}>
                  {seg.content}
                </Text>
              </View>
            ) : (
              <Text key={idx} selectable style={[styles.bodyText, { color: palette.ink }]}>
                {seg.content.trim()}
              </Text>
            ),
          )}
        </View>
      )}

      {/* 生成式可视化块 */}
      {!!message.blocks?.length && (
        <View style={styles.blocksWrap}>
          {message.blocks.map((block, idx) => (
            <BlockView key={idx} block={block} palette={palette} onQuickAsk={onQuickAsk} />
          ))}
        </View>
      )}

      {/* 内嵌提案卡 */}
      {linkedProposals.map((proposal) => (
        <ProposalCard
          key={proposal.id}
          proposal={proposal}
          palette={palette}
          onApprove={onApproveProposal}
          onReject={onRejectProposal}
          onUndo={onUndoProposal}
        />
      ))}

      {/* 错误提示 */}
      {message.status === 'error' && (
        <View style={[styles.errorBanner, { backgroundColor: palette.failedSoft }]}>
          <AlertTriangle size={14} color={palette.failed} />
          <Text style={{ color: palette.failed, fontSize: 12, flex: 1 }}>{message.error || '本轮回复出错'}</Text>
        </View>
      )}

      {/* 快捷追问建议 */}
      {!streaming && !!message.suggestions?.length && (
        <View style={styles.suggestionsWrap}>
          {message.suggestions.slice(0, 3).map((sug, idx) => (
            <Pressable
              key={idx}
              onPress={() => onQuickAsk(sug)}
              style={[styles.suggestionChip, { borderColor: palette.border, backgroundColor: palette.paper }]}
            >
              <Text style={{ fontSize: 12, color: palette.ink2 }}>{sug}</Text>
            </Pressable>
          ))}
        </View>
      )}

      {/* 页脚操作 */}
      {!streaming && !!message.text && (
        <View style={styles.replyFooter}>
          <Pressable onPress={() => void copyText(message.text)} style={styles.copyBtn}>
            <Copy size={13} color={palette.ink3} />
            <Text style={{ fontSize: 12, color: palette.ink3 }}>{copied ? '已复制' : '复制全文'}</Text>
          </Pressable>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  systemRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: SPACE[2], marginBottom: SPACE[3] },
  systemText: { flex: 1, fontSize: 12, lineHeight: 17 },
  userWrap: { alignItems: 'flex-end', marginBottom: SPACE[3], paddingLeft: 44 },
  userBubble: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: RADIUS.md,
    borderBottomRightRadius: 4,
    maxWidth: '100%',
  },
  userText: { fontSize: 15, lineHeight: 22 },
  userErr: { fontSize: 12, marginTop: 4 },
  replyCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: SPACE[3],
    marginBottom: SPACE[3],
    gap: SPACE[2],
  },
  replyHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  agentBadge: { width: 24, height: 24, borderRadius: 6, alignItems: 'center', justifyContent: 'center' },
  authorName: { fontSize: 13, fontWeight: '600', flex: 1 },
  liveChip: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  thinkingBox: { borderRadius: RADIUS.sm, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 8, gap: 6 },
  thinkingHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  thinkingText: { fontSize: 12, lineHeight: 18 },
  toolsWrap: { gap: 6 },
  toolRow: { borderRadius: RADIUS.sm, borderWidth: 1, overflow: 'hidden' },
  toolHead: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
  toolTitle: { fontSize: 12, fontWeight: '500', flex: 1 },
  toolMs: { fontSize: 11 },
  toolBody: { borderTopWidth: 1, padding: 10, gap: 6 },
  toolMeta: { fontSize: 11, fontWeight: '600' },
  codeText: { fontSize: 11, fontFamily: 'Courier', padding: 8, borderRadius: 6, overflow: 'hidden' },
  bodyWrap: { gap: SPACE[2] },
  bodyText: { fontSize: 15, lineHeight: 23 },
  codeBlock: { borderRadius: RADIUS.sm, borderWidth: 1, overflow: 'hidden' },
  codeHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  copyMini: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  codeBlockText: { fontSize: 12, lineHeight: 18, fontFamily: 'Courier', paddingHorizontal: 10, paddingBottom: 10 },
  blocksWrap: { gap: SPACE[2] },
  blockCard: { borderRadius: RADIUS.sm, borderWidth: 1, padding: 10, gap: 6 },
  blockTitle: { fontSize: 13, fontWeight: '600' },
  blockText: { fontSize: 13, lineHeight: 19 },
  statsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  statCell: { minWidth: '46%', flex: 1, borderRadius: RADIUS.sm, borderWidth: 1, padding: 8, gap: 2 },
  statLabel: { fontSize: 11 },
  statValue: { fontSize: 18, fontWeight: '700' },
  statHint: { fontSize: 11 },
  checkRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
  actionsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  actionBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: RADIUS.pill, borderWidth: 1 },
  entityHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: RADIUS.xs },
  badgeText: { fontSize: 11, fontWeight: '600' },
  proposalCard: { borderRadius: RADIUS.sm, borderWidth: 1, padding: 12, gap: 8 },
  proposalHead: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  proposalTitle: { fontSize: 14, fontWeight: '600' },
  proposalSub: { fontSize: 12, lineHeight: 18 },
  previewToggle: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  previewBox: { padding: 8, borderRadius: 6, gap: 4 },
  proposalActionsWrap: { gap: 8 },
  confirmInput: { height: 36, borderWidth: 1, borderRadius: RADIUS.sm, paddingHorizontal: 10, fontSize: 13 },
  proposalBtnRow: { flexDirection: 'row', gap: 8 },
  primarySmBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    height: 34,
    borderRadius: RADIUS.sm,
  },
  ghostSmBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    height: 34,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
  },
  errorBanner: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, borderRadius: RADIUS.sm },
  suggestionsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 },
  suggestionChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: RADIUS.pill, borderWidth: 1 },
  replyFooter: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 2 },
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 2 },
})
