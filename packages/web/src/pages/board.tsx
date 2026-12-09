import { useCallback, useEffect, useRef, useState } from 'react'
import type { RunAgentSessionSummary, RunSummary, UserDevice } from '@meshonal/core'
import { useAsync, useSource, type DataSource, type SpaceDevice } from '../api'
import { ExecutionBoard } from '../components/execution-board'
import { useCrumbs } from '../components/layout'
import { buildSpaceBoardCards, type BoardCard } from '../lib/execution-board'
import { useLocation } from '../lib/router'
import { onTabReturn } from '../lib/visible'
import './board.css'

const MAX_SESSION_RUNS = 8
const FEED_THROTTLE_MS = 600
const ACTIVE_POLL_MS = 6_000
const EMPTY_CARDS: BoardCard[] = []

interface BoardSnapshot {
  cards: BoardCard[]
  hasActiveRuns: boolean
}

function isActiveRun(run: RunSummary): boolean {
  return run.status === 'running' || run.status === 'waiting_human'
}

/**
 * 选取要展开节点会话的运行（上限 8 条）：
 * 1) 所有运行中 / 等人的活跃运行；
 * 2) 每个需求的主流程运行（防止被频繁的 Lead 单回合刷屏挤掉）；
 * 3) 其余按最近时间补足（历史已结束的 Lead 单回合最多保留最近 3 条）。
 */
function pickSessionRuns(runs: RunSummary[], primaryRunIds: Set<string>): RunSummary[] {
  const byRecency = [...runs].sort(
    (a, b) => (Date.parse(b.endedAt ?? b.startedAt) || 0) - (Date.parse(a.endedAt ?? a.startedAt) || 0),
  )
  const picked: RunSummary[] = []
  const seen = new Set<string>()
  const add = (r: RunSummary) => {
    if (seen.has(r.runId) || picked.length >= MAX_SESSION_RUNS) return
    seen.add(r.runId)
    picked.push(r)
  }

  for (const r of byRecency) if (isActiveRun(r)) add(r)
  for (const r of byRecency) if (primaryRunIds.has(r.runId)) add(r)

  const finishedLeadByReq = new Set<string>()
  for (const r of byRecency) {
    const isFinishedLead = r.workflowId === 'lead' && !isActiveRun(r) && r.status !== 'failed'
    if (isFinishedLead) {
      // 同一需求已结束的历史 Lead 单回合只留最近 1 条，避免待验收列堆满重复的“Lead 回合”卡片
      if (finishedLeadByReq.has(r.requirementId)) continue
      finishedLeadByReq.add(r.requirementId)
    }
    add(r)
  }
  return picked
}

function mergeDeviceNames(
  spaceDevices: SpaceDevice[],
  myDevices: UserDevice[],
): Array<{ id: string; displayName: string }> {
  const byId = new Map<string, string>()
  for (const d of spaceDevices) {
    byId.set(d.nodeId, d.displayName?.trim() || d.nodeId)
  }
  for (const d of myDevices) {
    const name = d.displayName.trim()
    if (name || !byId.has(d.id)) byId.set(d.id, name || d.id)
  }
  return [...byId.entries()].map(([id, displayName]) => ({ id, displayName }))
}

async function fetchBoardSnapshot(ds: DataSource, spaceId?: string): Promise<BoardSnapshot> {
  const [project, runs, spaceDevices, myDevices, threads] = await Promise.all([
    ds.project(),
    ds.runs(),
    ds.devices().catch(() => ({ spaceId: spaceId ?? '', devices: [] as SpaceDevice[] })),
    ds.myDevices ? ds.myDevices().catch(() => [] as UserDevice[]) : Promise.resolve([] as UserDevice[]),
    ds.stewardThreads().catch(() => []),
  ])

  const primaryRunIds = new Set<string>()
  for (const r of project.requirements) {
    if (r.primaryRunId) primaryRunIds.add(r.primaryRunId)
    else if (r.latestRunId) primaryRunIds.add(r.latestRunId)
  }

  const targetRuns = pickSessionRuns(runs, primaryRunIds)
  const sessionEntries = await Promise.all(
    targetRuns.map(async (r): Promise<[string, RunAgentSessionSummary[]]> => [
      r.runId,
      await ds.runSessions(r.runId).catch(() => []),
    ]),
  )
  const runSessionsByRunId: Record<string, RunAgentSessionSummary[]> = Object.fromEntries(sessionEntries)
  const devices = mergeDeviceNames(spaceDevices.devices, myDevices)
  const cards = buildSpaceBoardCards({ project, runs, runSessionsByRunId, threads, devices })
  return { cards, hasActiveRuns: runs.some(isActiveRun) }
}

export function BoardPage() {
  const ds = useSource()
  const { spaceId } = useLocation()
  useCrumbs([{ label: '执行看板' }], [])

  const q = useAsync((s) => fetchBoardSnapshot(s, spaceId), [spaceId])
  const [manualRefreshing, setManualRefreshing] = useState(false)

  const reloadRef = useRef(q.reload)
  reloadRef.current = q.reload
  const loadingRef = useRef(q.loading)
  loadingRef.current = q.loading

  useEffect(() => {
    if (!q.loading) setManualRefreshing(false)
  }, [q.loading])

  const handleRefresh = useCallback(() => {
    setManualRefreshing(true)
    reloadRef.current()
  }, [])

  // 订阅空间动态流（节流刷新）与长后台切回补拉，驱动看板列自动流转
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleReload = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        reloadRef.current()
      }, FEED_THROTTLE_MS)
    }
    const offFeed = ds.subscribeStewardFeed((item) => {
      if (item.type === 'unread') return
      scheduleReload()
    })
    const offReturn = onTabReturn(() => {
      reloadRef.current()
    })
    return () => {
      offFeed()
      offReturn()
      if (timer) clearTimeout(timer)
    }
  }, [ds, spaceId])

  const cards = q.data?.cards ?? EMPTY_CARDS
  const hasLiveWork = Boolean(q.data && (q.data.hasActiveRuns || cards.some((c) => c.spinning)))

  // 有运行中 Agent 或活跃运行时每 6 秒轻量轮询；标签页隐藏时暂停，切回且错过轮询时立即补拉
  useEffect(() => {
    if (!hasLiveWork) return
    let skippedWhileHidden = false
    const id = window.setInterval(() => {
      if (document.hidden) {
        skippedWhileHidden = true
        return
      }
      if (loadingRef.current) return
      reloadRef.current()
    }, ACTIVE_POLL_MS)
    const onVisible = () => {
      if (!document.hidden && skippedWhileHidden && !loadingRef.current) {
        skippedWhileHidden = false
        reloadRef.current()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [hasLiveWork, spaceId])

  const initialLoading = q.loading && !q.data
  const refreshing = manualRefreshing && q.loading

  return (
    <div className="board-page">
      <ExecutionBoard
        scopeKey={`space:${spaceId ?? 'default'}`}
        title="执行看板"
        subtitle="按 Agent 实时状态自动流转 · 关联任务、执行机器与 Harness 会话"
        cards={cards}
        loading={initialLoading}
        error={q.data || initialLoading ? undefined : q.error}
        onRetry={handleRefresh}
        onRefresh={handleRefresh}
        refreshing={refreshing}
      />
    </div>
  )
}
