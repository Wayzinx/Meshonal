import type {
  ProjectOverview,
  RunAgentSessionSummary,
  RunDetail,
  RunSummary,
  StewardThread,
} from '@meshonal/core'
import { toolAction } from './actions'
import { NODE_STATUS, REQ_STATUS, type Tone } from './status'

export type BoardColumnId = 'attention' | 'running' | 'review' | 'todo' | 'idle'
export type BoardMode = 'auto' | 'manual'

export interface BoardColumnMeta {
  id: BoardColumnId
  label: string
  tone: Tone
  emptyText: string
}

export const BOARD_COLUMNS: ReadonlyArray<BoardColumnMeta> = [
  { id: 'attention', label: '需要你', tone: 'waiting', emptyText: '暂无需要你处理的事项' },
  { id: 'running', label: '进行中', tone: 'running', emptyText: '当前没有运行中的 Agent' },
  { id: 'review', label: '待验收', tone: 'success', emptyText: '暂无待验收的完成卡片' },
  { id: 'todo', label: '待办', tone: 'pending', emptyText: '暂无等待排期的节点' },
  { id: 'idle', label: '空闲', tone: 'skipped', emptyText: '暂无空闲或已归档项' },
]

export interface BoardCard {
  id: string
  kind: 'node' | 'requirement' | 'thread'
  autoColumn: BoardColumnId
  title: string
  subtitle?: string
  statusLabel: string
  statusTone: Tone
  spinning?: boolean
  /** 关联任务 / 需求 / 运行节点 */
  requirementId?: string
  requirementTitle?: string
  runId?: string
  nodeId?: string
  stage?: string
  /** 执行机器与目录 */
  machineKey: string
  machineLabel: string
  cwd?: string
  /** 执行 Agent（Claude Code / Codex / Antigravity 等） */
  harnessKey?: string
  harnessLabel?: string
  role?: string
  model?: string
  /** 进度与指标 */
  resumable?: boolean
  messageCount?: number
  updatedAt?: string
  durationMs?: number
  /** 直达会话与任务 */
  sessionHref: string
  sessionLabel?: string
  taskHref?: string
}

export interface BoardFilter {
  query: string
  machine: string
  harness: string
  showArchived: boolean
}

const HARNESS_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  trae: 'Trae',
  gemini: 'Gemini',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  qwen: 'Qwen',
  kimi: 'Kimi',
  pi: 'Pi',
  dsh: 'DSH',
  native: '内置模型',
  mock: '演示 Agent',
}

/** 归一化 harness 标识（claude-acp -> claude-code，codex-acp -> codex），便于筛选与图标展示。 */
export function normalizeHarnessKey(raw?: string): string | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (!lower) return undefined
  if (lower === 'claude' || lower === 'claude-acp' || lower.startsWith('claude-code')) return 'claude-code'
  if (lower === 'codex-acp' || lower.startsWith('codex')) return 'codex'
  if (lower.includes('antigravity') || lower === 'agy') return 'antigravity'
  if (lower === 'gemini-acp' || lower.startsWith('gemini')) return 'gemini'
  return lower
}

export function harnessDisplayName(raw?: string): string {
  const key = normalizeHarnessKey(raw)
  if (!key) return 'Agent'
  return HARNESS_NAMES[key] ?? raw!
}

function activityPhrase(activity?: { state: string; tool?: string; input?: string }): string | undefined {
  if (!activity) return undefined
  if (activity.state === 'thinking') return '正在思考'
  if (activity.state === 'compacting') return '正在压缩上下文'
  if (activity.tool) {
    const a = toolAction(activity.tool, activity.input ?? '')
    return `正在${a.verb}${a.target ? ` ${a.target}` : ''}`
  }
  return '正在执行'
}

/** 将单个运行节点的实时状态映射为看板自动流转列。 */
export function autoColumnForNode(
  status: string,
  opts?: { activeFollowup?: boolean; liveTurn?: boolean; waitingUntil?: number },
): BoardColumnId {
  if (opts?.waitingUntil) return 'attention'
  if (opts?.activeFollowup || opts?.liveTurn || status === 'running') return 'running'
  if (status === 'waiting_human' || status === 'failed' || status === 'blocked') return 'attention'
  if (status === 'succeeded') return 'review'
  if (status === 'pending' || status === 'ready') return 'todo'
  return 'idle'
}

/** 单次运行（/run/:runId?view=board）的 Agent 执行看板卡片构建。 */
export function buildRunBoardCards(params: {
  runId: string
  detail: RunDetail
  sessions: RunAgentSessionSummary[]
  requirementTitle?: string
  deviceNames?: Record<string, string>
}): BoardCard[] {
  const { runId, detail, sessions, requirementTitle, deviceNames = {} } = params
  const stageTitles = new Map(detail.workflow.stages.map((s) => [s.id, s.title]))
  const byNode = new Map(sessions.map((s) => [s.nodeId, s]))

  return detail.graph.nodes.map((n) => {
    const s = byNode.get(n.id)
    const nodeState = detail.run.nodes[n.id]
    const rawHarness = s?.harness ?? n.harness ?? nodeState?.sessionRef?.harness
    const harnessKey = normalizeHarnessKey(rawHarness)
    const deviceId = s?.deviceId ?? nodeState?.sessionRef?.deviceId
    const machineKey = deviceId ?? 'local-hub'
    const machineLabel = deviceId ? (deviceNames[deviceId] ?? deviceId) : '本机 Hub'
    const spinning = Boolean(s?.activeFollowup || s?.liveTurn || n.status === 'running')
    const col = autoColumnForNode(n.status, {
      activeFollowup: s?.activeFollowup,
      liveTurn: s?.liveTurn,
      waitingUntil: s?.waitingUntil,
    })
    const meta = NODE_STATUS[s?.activeFollowup ? 'running' : n.status]
    const statusLabel = s?.activeFollowup
      ? '续聊中'
      : s?.waitingUntil
        ? '等追问'
        : s?.liveTurn
          ? '实时运行'
          : meta.label
    const subtitle =
      n.error ||
      activityPhrase(n.activity) ||
      n.summary ||
      n.goal ||
      (s?.sessionId ? '可续接原会话查看完整过程' : undefined)

    return {
      id: `${runId}:${n.id}`,
      kind: 'node',
      autoColumn: col,
      title: n.title,
      subtitle,
      statusLabel,
      statusTone: spinning ? 'running' : meta.tone,
      spinning,
      requirementId: detail.run.requirementId,
      requirementTitle,
      runId,
      nodeId: n.id,
      stage: n.stage ? (stageTitles.get(n.stage) ?? n.stage) : undefined,
      machineKey,
      machineLabel,
      harnessKey,
      harnessLabel: harnessKey ? harnessDisplayName(harnessKey) : undefined,
      role: n.role ?? s?.role,
      resumable: Boolean(s?.sessionId || s?.liveTurn),
      messageCount: s ? s.messageCount + s.followupCount * 2 : undefined,
      updatedAt: s?.lastActivityAt ?? n.endedAt ?? n.startedAt,
      durationMs: n.activeMs,
      sessionHref: `/run/${encodeURIComponent(runId)}?view=sessions&node=${encodeURIComponent(n.id)}`,
      sessionLabel: '打开会话',
      taskHref: detail.run.requirementId ? `/req/${encodeURIComponent(detail.run.requirementId)}` : undefined,
    }
  })
}

/** 空间全局执行看板（/board）：汇总所有运行中的节点 Agent、需求卡点以及空间/设备会话。 */
export function buildSpaceBoardCards(params: {
  project: ProjectOverview
  runs: RunSummary[]
  runSessionsByRunId: Record<string, RunAgentSessionSummary[]>
  threads?: StewardThread[]
  devices?: Array<{ id: string; displayName: string }>
}): BoardCard[] {
  const { project, runs, runSessionsByRunId, threads = [], devices = [] } = params
  const deviceNames: Record<string, string> = Object.fromEntries(devices.map((d) => [d.id, d.displayName]))
  const reqMap = new Map(project.requirements.map((r) => [r.id, r]))
  const cards: BoardCard[] = []
  const coveredReqs = new Set<string>()

  // 1. 运行节点级的 Agent 会话卡片（最细粒度：知道哪个 Agent 在哪个需求的哪个节点干什么）
  for (const run of runs) {
    const sessions = runSessionsByRunId[run.runId]
    if (!sessions?.length) continue
    const req = reqMap.get(run.requirementId)
    coveredReqs.add(run.requirementId)
    for (const s of sessions) {
      // 未开始且无消息的历史旧运行节点不刷屏；运行中的 run 保留所有待办节点
      if (run.status !== 'running' && run.status !== 'waiting_human' && s.status === 'pending' && s.messageCount === 0) {
        continue
      }
      const harnessKey = normalizeHarnessKey(s.harness)
      const machineKey = s.deviceId ?? 'local-hub'
      const machineLabel = s.deviceId ? (deviceNames[s.deviceId] ?? s.deviceId) : '本机 Hub'
      const spinning = Boolean(s.activeFollowup || s.liveTurn || s.status === 'running')
      const col = autoColumnForNode(s.status, {
        activeFollowup: s.activeFollowup,
        liveTurn: s.liveTurn,
        waitingUntil: s.waitingUntil,
      })
      const meta = NODE_STATUS[s.activeFollowup ? 'running' : s.status]
      // 避免“Lead 回合”卡片正文重复写“Lead 回合 · 角色 lead”，优先展示需求标题或来源摘要
      const workflowLabel = run.workflowTitle ?? run.workflowId
      const originTitle = run.origin?.title?.trim()
      const cleanSubtitle =
        (originTitle && originTitle !== s.title ? originTitle : undefined) ??
        (workflowLabel && workflowLabel !== s.title ? workflowLabel : undefined) ??
        (req?.title && req.title !== s.title ? req.title : undefined)
      cards.push({
        id: `node:${run.runId}:${s.nodeId}`,
        kind: 'node',
        autoColumn: col,
        title: s.title,
        subtitle: cleanSubtitle,
        statusLabel: s.activeFollowup ? '续聊中' : s.waitingUntil ? '等追问' : meta.label,
        statusTone: spinning ? 'running' : meta.tone,
        spinning,
        requirementId: run.requirementId,
        requirementTitle: req?.title,
        runId: run.runId,
        nodeId: s.nodeId,
        machineKey,
        machineLabel,
        harnessKey,
        harnessLabel: harnessKey ? harnessDisplayName(harnessKey) : undefined,
        role: s.role,
        resumable: Boolean(s.sessionId || s.liveTurn),
        messageCount: s.messageCount + s.followupCount * 2,
        updatedAt: s.lastActivityAt ?? run.startedAt,
        sessionHref: `/run/${encodeURIComponent(run.runId)}?view=sessions&node=${encodeURIComponent(s.nodeId)}`,
        sessionLabel: '打开会话',
        taskHref: `/req/${encodeURIComponent(run.requirementId)}`,
      })
    }
  }

  // 2. 尚未展开节点会话的活跃/待办需求，作为任务卡兜底呈现在看板上
  for (const r of project.requirements) {
    if (coveredReqs.has(r.id) || r.status === 'archived') continue
    const running =
      r.stages.some((s) => s.status === 'running') ||
      r.current?.status === 'running' ||
      Boolean(r.recentRuns?.some((run) => run.status === 'running'))
    const col: BoardColumnId =
      r.pendingAttention > 0 || r.status === 'blocked'
        ? 'attention'
        : running
          ? 'running'
          : r.status === 'delivered'
            ? 'review'
            : r.status === 'draft'
              ? 'todo'
              : 'idle'
    cards.push({
      id: `req:${r.id}`,
      kind: 'requirement',
      autoColumn: col,
      title: r.title,
      subtitle: r.current ? `${r.current.title} · ${NODE_STATUS[r.current.status].label}` : r.primaryWorkflowTitle,
      statusLabel: r.pendingAttention > 0 ? `${r.pendingAttention} 项待决定` : REQ_STATUS[r.status].label,
      statusTone: r.pendingAttention > 0 ? 'waiting' : running ? 'running' : REQ_STATUS[r.status].tone,
      spinning: running,
      requirementId: r.id,
      requirementTitle: r.title,
      runId: r.primaryRunId ?? r.latestRunId,
      machineKey: 'local-hub',
      machineLabel: '本机 Hub',
      updatedAt: r.updatedAt,
      sessionHref: `/req/${encodeURIComponent(r.id)}?tab=chat`,
      sessionLabel: '进入群聊',
      taskHref: `/req/${encodeURIComponent(r.id)}`,
    })
  }

  // 3. 空间管家 / 设备会话卡片（类似 Persona 里的 Agent 会话列）
  for (const t of threads) {
    if (t.archivedAt) continue
    const harnessKey = normalizeHarnessKey(t.runtime?.harness)
    const deviceId = t.runtime?.device
    const machineKey = deviceId ?? 'local-hub'
    const machineLabel = deviceId ? (deviceNames[deviceId] ?? deviceId) : '本机 Hub'
    const spinning = t.status === 'replying'
    const needsAttention = (t.pendingProposals ?? 0) > 0 || t.status === 'error' || t.status === 'interrupted'
    const recentCompleted = !spinning && !needsAttention && Boolean(t.pinnedAt)
    const col: BoardColumnId = needsAttention
      ? 'attention'
      : spinning
        ? 'running'
        : recentCompleted
          ? 'review'
          : 'idle'
    const statusLabel = spinning
      ? '回复中'
      : (t.pendingProposals ?? 0) > 0
        ? `${t.pendingProposals} 个提案待批`
        : t.status === 'error'
          ? '出错'
          : t.status === 'interrupted'
            ? '已中断'
            : recentCompleted
              ? '置顶关注'
              : '空闲'
    const statusTone: Tone = spinning
      ? 'running'
      : (t.pendingProposals ?? 0) > 0 || t.status === 'interrupted'
        ? 'waiting'
        : t.status === 'error'
          ? 'failed'
          : recentCompleted
            ? 'success'
            : 'skipped'
    cards.push({
      id: `thread:${t.id}`,
      kind: 'thread',
      autoColumn: col,
      title: t.title || '新对话',
      subtitle: t.error ?? t.lastMessage?.slice(0, 88),
      statusLabel,
      statusTone,
      spinning,
      requirementId: t.requirementId,
      requirementTitle: t.requirementTitle,
      machineKey,
      machineLabel,
      cwd: t.runtime?.dir,
      harnessKey,
      harnessLabel: harnessKey ? harnessDisplayName(harnessKey) : '总管',
      model: t.runtime?.model,
      messageCount: t.messageCount,
      updatedAt: t.updatedAt,
      sessionHref: `/solo?thread=${encodeURIComponent(t.id)}`,
      sessionLabel: '打开会话',
      taskHref: t.requirementId ? `/req/${encodeURIComponent(t.requirementId)}` : undefined,
    })
  }

  // 每列按活跃度与最近更新时间降序
  return cards.sort((a, b) => {
    const liveDelta = Number(Boolean(b.spinning)) - Number(Boolean(a.spinning))
    if (liveDelta !== 0) return liveDelta
    return (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0)
  })
}

export function resolveCardColumn(
  card: BoardCard,
  mode: BoardMode,
  manualColumns: Record<string, BoardColumnId>,
): BoardColumnId {
  if (mode === 'manual' && manualColumns[card.id]) return manualColumns[card.id]!
  return card.autoColumn
}

export function filterBoardCards(
  cards: BoardCard[],
  filter: BoardFilter,
  archivedIds: ReadonlySet<string>,
): BoardCard[] {
  const q = filter.query.trim().toLowerCase()
  return cards.filter((c) => {
    const isArchived = archivedIds.has(c.id)
    if (!filter.showArchived && isArchived) return false
    if (filter.machine && filter.machine !== 'all' && c.machineKey !== filter.machine) return false
    if (filter.harness && filter.harness !== 'all' && c.harnessKey !== filter.harness) return false
    if (!q) return true
    const hay = [
      c.title,
      c.subtitle,
      c.requirementId,
      c.requirementTitle,
      c.stage,
      c.machineLabel,
      c.cwd,
      c.harnessLabel,
      c.harnessKey,
      c.role,
      c.model,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })
}

export function collectBoardFacets(cards: BoardCard[]): {
  machines: Array<{ key: string; label: string; count: number }>
  harnesses: Array<{ key: string; label: string; count: number }>
} {
  const mMap = new Map<string, { key: string; label: string; count: number }>()
  const hMap = new Map<string, { key: string; label: string; count: number }>()
  for (const c of cards) {
    const m = mMap.get(c.machineKey)
    if (m) m.count++
    else mMap.set(c.machineKey, { key: c.machineKey, label: c.machineLabel, count: 1 })
    if (c.harnessKey) {
      const h = hMap.get(c.harnessKey)
      if (h) h.count++
      else hMap.set(c.harnessKey, { key: c.harnessKey, label: c.harnessLabel ?? harnessDisplayName(c.harnessKey), count: 1 })
    }
  }
  return {
    machines: [...mMap.values()].sort((a, b) => b.count - a.count),
    harnesses: [...hMap.values()].sort((a, b) => b.count - a.count),
  }
}
