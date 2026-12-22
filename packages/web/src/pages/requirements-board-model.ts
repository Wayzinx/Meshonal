import type { NeedItem, RequirementSummary, RunAgentSessionSummary, RunSummary, StewardThread } from '@meshonal/core'
import { NEED_KIND } from '../components/need-kind'
import { waitText } from '../components/dispatch-reason'
import { harnessDisplayName, normalizeHarnessKey } from '../lib/harness-name'
import { nodeStatusMeta, type Tone } from '../lib/status'

export type BoardColumnId = 'needs' | 'running' | 'queued' | 'review'

export const BOARD_COLUMNS: ReadonlyArray<{ id: BoardColumnId; label: string; tone: Tone; empty: string }> = [
  { id: 'needs', label: '等人处理', tone: 'waiting', empty: '没有等人处理的事' },
  { id: 'running', label: '进行中', tone: 'running', empty: '没有 Agent 在执行' },
  { id: 'queued', label: '排队中', tone: 'pending', empty: '没有排队的步骤' },
  { id: 'review', label: '待验收', tone: 'success', empty: '没有等验收的需求' },
]

export interface BoardCard {
  id: string
  column: BoardColumnId
  title: string
  detail?: string
  label: string
  tone: Tone
  live?: boolean
  href: string
  at?: string
  requirementId?: string
  requirementTitle?: string
  harness?: string
  harnessLabel?: string
  role?: string
  machine?: string
}

export interface BoardInput {
  needs: NeedItem[]
  requirements: Array<Pick<RequirementSummary, 'id' | 'title'>>
  runs: RunSummary[]
  sessions: Record<string, RunAgentSessionSummary[]>
  threads?: StewardThread[]
  /** 设备 id → 显示名。 */
  devices?: Record<string, string>
}

const e = encodeURIComponent
/** 还有进程在推进的运行：中断的运行状态还是 running，但没有人在执行，它在待办里。 */
export const isActiveRun = (run: RunSummary): boolean => (run.status === 'running' || run.status === 'waiting_human') && !run.interrupted
const executing = (s: RunAgentSessionSummary) => s.status === 'running' || s.liveTurn || s.activeFollowup
const QUEUED_NAMES = 4

function needCard(need: NeedItem): BoardCard {
  const kind = NEED_KIND[need.kind]
  return {
    id: need.key, column: need.kind === 'acceptance' ? 'review' : 'needs', title: need.title, detail: need.detail, label: kind.label,
    tone: need.kind === 'risk' && need.level === 'high' ? 'failed' : kind.tone, href: need.href, at: need.at,
    requirementId: need.requirementId, requirementTitle: need.requirementTitle,
  }
}

function runCards(run: RunSummary, sessions: RunAgentSessionSummary[], requirementTitle: string | undefined, devices: Record<string, string>): BoardCard[] {
  const base = { requirementId: run.requirementId, requirementTitle }
  const href = (nodeId: string) => `/run/${e(run.runId)}?view=sessions&node=${e(nodeId)}`
  const detail = [run.origin?.title?.trim(), run.workflowTitle ?? run.workflowId].find(Boolean)
  const cards = sessions.filter(executing).map((s): BoardCard => {
    const harness = normalizeHarnessKey(s.harness)
    if (s.waiting && !s.activeFollowup) return {
      ...base, id: `node:${run.runId}:${s.nodeId}`, column: 'queued', title: s.title, detail: waitText(s.waiting),
      label: s.waiting.kind === 'slot' ? '等名额' : '等恢复', tone: nodeStatusMeta(s.status, s.waiting).tone, href: href(s.nodeId), at: s.waiting.since, role: s.role,
    }
    return {
      ...base, id: `node:${run.runId}:${s.nodeId}`, column: 'running', title: s.title, detail: detail === s.title ? undefined : detail,
      label: s.activeFollowup ? '续聊中' : '运行中', tone: 'running', live: true, href: href(s.nodeId), at: s.lastActivityAt ?? run.startedAt,
      ...(harness ? { harness, harnessLabel: harnessDisplayName(harness) } : {}), role: s.role, machine: s.deviceId ? devices[s.deviceId] ?? s.deviceId : undefined,
    }
  })
  // 一次运行后面可能还有几十步：合成一张卡，只点名最先轮到的几步
  const waiting = sessions.filter((s) => !executing(s) && (s.status === 'ready' || s.status === 'pending'))
  if (!waiting.length) return cards
  const ready = waiting.filter((s) => s.status === 'ready')
  const names = [...ready, ...waiting.filter((s) => s.status === 'pending')].slice(0, QUEUED_NAMES).map((s) => s.title)
  return [...cards, {
    ...base, id: `queue:${run.runId}`, column: 'queued', title: `后面还有 ${waiting.length} 步`, detail: names.join('、') + (waiting.length > names.length ? '……' : ''),
    label: ready.length ? `${ready.length} 步可以开始` : '等前面完成', tone: 'pending', href: `/run/${e(run.runId)}`, at: run.startedAt,
  }]
}

function threadCard(thread: StewardThread, devices: Record<string, string>): BoardCard {
  const harness = thread.runtime?.device ? normalizeHarnessKey(thread.runtime.harness) : undefined
  return {
    id: `thread:${thread.id}`, column: 'running', title: thread.title || '新对话', detail: '和总管的对话', label: '回复中', tone: 'running', live: true,
    href: `/?thread=${e(thread.id)}`, at: thread.updatedAt, requirementId: thread.requirementId, requirementTitle: thread.requirementTitle,
    ...(harness ? { harness, harnessLabel: harnessDisplayName(harness) } : {}), machine: thread.runtime?.device ? devices[thread.runtime.device] ?? thread.runtime.device : undefined,
  }
}

/**
 * 需求看板：只放还在进行的事。「等人处理」「待验收」直接取待办清单（docs/design/48 §4），不另算一套；
 * 「进行中」「排队中」来自活跃的运行和正在回复的对话。跑完的、历史的都不上看板。
 */
export function boardCards({ needs, requirements, runs, sessions, threads = [], devices = {} }: BoardInput): BoardCard[] {
  const titles = new Map(requirements.map((r) => [r.id, r.title]))
  return [
    ...needs.map(needCard),
    ...runs.filter(isActiveRun).flatMap((run) => runCards(run, sessions[run.runId] ?? [], titles.get(run.requirementId), devices)),
    ...threads.filter((t) => !t.archivedAt && t.status === 'replying').map((t) => threadCard(t, devices)),
  ]
}
