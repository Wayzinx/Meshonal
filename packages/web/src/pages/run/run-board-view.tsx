import { useMemo, useRef, type ReactNode } from 'react'
import type { RunAgentSessionSummary, RunDetail } from '@meshonal/core'
import { useAsync } from '../../api'
import type { SpaceDevice } from '../../api/devices'
import { ExecutionBoard } from '../../components/execution-board'
import { buildRunBoardCards } from '../../lib/execution-board'
import { setQuery } from '../../lib/router'

export interface RunBoardViewProps {
  runId: string
  detail: RunDetail
  liveTick: number
  requirementTitle?: string
  toolbar: ReactNode
}

/**
 * 单次运行看板视图（/run/:runId?view=board）：
 * 聚合本次运行的所有节点图状态、Agent 会话活跃度与执行设备信息，以 5 列看板实时流转呈现。
 */
export function RunBoardView({
  runId,
  detail,
  liveTick,
  requirementTitle,
  toolbar,
}: RunBoardViewProps) {
  const sessionsQuery = useAsync((ds) => ds.runSessions(runId), [runId, liveTick, detail.run.status])
  const devicesQuery = useAsync(
    (ds) => ds.devices().catch(() => ({ spaceId: '', devices: [] as SpaceDevice[] })),
    [],
  )

  // liveTick 刷新期间保留同一 runId 最近一次成功拉到的会话列表，避免看板卡片短暂抖动
  const cachedSessions = useRef<{ runId: string; data?: RunAgentSessionSummary[] }>({ runId })
  if (cachedSessions.current.runId !== runId) {
    cachedSessions.current = { runId, data: sessionsQuery.data }
  } else if (sessionsQuery.data !== undefined) {
    cachedSessions.current.data = sessionsQuery.data
  }
  const sessions = sessionsQuery.data ?? cachedSessions.current.data

  const deviceNames = useMemo(() => {
    const names: Record<string, string> = {}
    for (const d of devicesQuery.data?.devices ?? []) {
      if (d.displayName) names[d.nodeId] = d.displayName
    }
    return names
  }, [devicesQuery.data])

  const cards = useMemo(
    () =>
      buildRunBoardCards({
        runId,
        detail,
        sessions: sessions ?? [],
        requirementTitle,
        deviceNames,
      }),
    [runId, detail, sessions, requirementTitle, deviceNames],
  )

  const handleRefresh = () => {
    sessionsQuery.reload()
    devicesQuery.reload()
  }

  return (
    <ExecutionBoard
      scopeKey={`run:${runId}`}
      cards={cards}
      loading={sessions === undefined && sessionsQuery.loading && cards.length === 0}
      error={sessionsQuery.error}
      onRetry={sessionsQuery.reload}
      onRefresh={handleRefresh}
      refreshing={sessionsQuery.loading}
      toolbar={toolbar}
      onOpenSession={(c) => setQuery({ view: 'sessions', node: c.nodeId, dtab: undefined })}
    />
  )
}
