import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Laptop, MessagesSquare } from 'lucide-react'
import type { RunAgentSessionSummary, RunDetail, RunSummary } from '@meshonal/core'
import { useAsync } from '../../api'
import { AgentMark, markOf } from '../../components/agent-mark'
import { AgentIcon } from '../../components/steward/talk-picker'
import { EmptyState, ErrorState, Segmented, Skeleton, StatusBadge } from '../../components/ui'
import { harnessDisplayName } from '../../lib/harness-name'
import { fmtTime } from '../../lib/format'
import { useLastDefined, usePresence } from '../../lib/motion'
import { navigate, setQuery } from '../../lib/router'
import { NODE_STATUS, nodeStatusMeta } from '../../lib/status'
import { NodeSessionTab } from './node-session'
import { SessionInspector } from './session-inspector'
import {
  buildSessionInspectorModel,
  type InspectorTabId,
  type SessionInspectorModel,
  type SubagentCallItem,
} from './session-inspector-model'
import { buildSessionViewModel } from './session-turns'
import './sessions-view.css'

type Filter = 'all' | 'active'

const EMPTY_SESSIONS: RunAgentSessionSummary[] = []
const EMPTY_RUNS: RunSummary[] = []

function shortClock(iso: string): string {
  const full = fmtTime(iso)
  // 侧栏窄行优先留给标题与状态：仅取 HH:mm（完整时间放在 title 悬停提示里）
  const m = /(\d{2}:\d{2})(?::\d{2})?$/.exec(full)
  return m ? m[1]! : full
}

/**
 * Workflow Agent 会话工作台（?view=sessions，Codex App 风格）：
 * 左侧会话栏 + 中央无边框回合流 + 右侧可折叠当前节点改动 Diff 面板。
 */
export function RunSessionsView({
  runId,
  detail,
  liveTick,
  selected,
  toolbar,
}: {
  runId: string
  detail: RunDetail
  liveTick: number
  selected?: string
  toolbar: ReactNode
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const [inspectorTab, setInspectorTab] = useState<InspectorTabId | null>(null)
  const [inspectorHighlight, setInspectorHighlight] = useState<{ id?: string; nonce: number }>({ nonce: 0 })
  const [reportedModel, setReportedModel] = useState<{ nodeId: string; model: SessionInspectorModel } | null>(null)
  const listQuery = useAsync((ds) => ds.runSessions(runId), [runId, liveTick, detail.run.status])
  const deliveryQuery = useAsync((ds) => ds.runDelivery(runId).catch(() => null), [runId, liveTick, detail.run.status])
  const childRunsQuery = useAsync(
    (ds) =>
      ds
        .runs(detail.run.requirementId)
        .then((rs) => rs.filter((r) => r.parentRunId === runId))
        .catch(() => []),
    [runId, detail.run.requirementId, liveTick, detail.run.status],
  )
  const sessions = listQuery.data ?? EMPTY_SESSIONS
  const delivery = deliveryQuery.data ?? null
  const childRuns = childRunsQuery.data ?? EMPTY_RUNS

  const visible = useMemo(() => {
    const base = filter === 'active'
      ? sessions.filter((s) => s.liveTurn || s.activeFollowup || Boolean(s.sessionId) || s.messageCount > 0 || s.followupCount > 0)
      : sessions
    return base.slice().sort((a, b) => {
      const score = (x: typeof a) => (x.activeFollowup ? 4 : x.liveTurn ? 3 : x.status === 'running' ? 2 : x.sessionId ? 1 : 0)
      return score(b) - score(a)
    })
  }, [sessions, filter])

  const activeId = useMemo(() => {
    if (selected && sessions.some((s) => s.nodeId === selected)) return selected
    return visible[0]?.nodeId ?? sessions[0]?.nodeId
  }, [selected, visible, sessions])

  useEffect(() => {
    if (!selected && activeId) setQuery({ node: activeId })
  }, [selected, activeId])

  useEffect(() => {
    setInspectorHighlight((prev) => (prev.id ? { id: undefined, nonce: prev.nonce } : prev))
  }, [activeId])

  const activeSummary = sessions.find((s) => s.nodeId === activeId)
  const nodeQuery = useAsync(
    (ds) => (activeId ? ds.node(runId, activeId) : Promise.resolve(undefined)),
    [runId, activeId, liveTick, activeSummary?.status],
  )

  const nodeData = nodeQuery.data

  const fallbackInspectorModel = useMemo(() => {
    if (!nodeData || !activeId) return null
    const vm = buildSessionViewModel(nodeData.events, nodeData.state.status === 'running')
    return buildSessionInspectorModel({
      runId,
      nodeId: activeId,
      detail: nodeData,
      attempts: vm.attempts,
      delivery,
      childRuns,
      siblingNodes: detail.graph.nodes,
    })
  }, [runId, activeId, nodeData, delivery, childRuns, detail.graph.nodes])

  const activeInspectorModel =
    activeId && reportedModel?.nodeId === activeId ? reportedModel.model : fallbackInspectorModel
  // 切换节点加载期间保持右栏挂载；关闭时用 usePresence 播完退场动画再卸载
  const showInspector = Boolean(inspectorTab && activeId)
  const inspectorPresence = usePresence(showInspector, 180)
  const shownInspectorTab = useLastDefined(inspectorTab)
  const shownInspectorNodeId = useLastDefined(activeId)

  const handleSelectInspectorTab = useCallback((tab: InspectorTabId | null, highlightId?: string) => {
    setInspectorTab(tab)
    if (tab && highlightId) {
      setInspectorHighlight((prev) => ({ id: highlightId, nonce: prev.nonce + 1 }))
    } else if (!tab) {
      setInspectorHighlight((prev) => ({ id: undefined, nonce: prev.nonce }))
    }
  }, [])

  const handleInspectorModel = useCallback(
    (model: SessionInspectorModel) => {
      if (!activeId) return
      setReportedModel((prev) => (prev?.nodeId === activeId && prev.model === model ? prev : { nodeId: activeId, model }))
    },
    [activeId],
  )

  const handleNavigateSubagent = useCallback(
    (sub: SubagentCallItem) => {
      if (sub.targetRunId && sub.targetRunId !== runId) {
        const q = sub.targetNodeId ? `?view=sessions&node=${encodeURIComponent(sub.targetNodeId)}` : '?view=sessions'
        navigate(`/run/${encodeURIComponent(sub.targetRunId)}${q}`)
        return
      }
      if (sub.targetNodeId) {
        setQuery({ view: 'sessions', node: sub.targetNodeId, dtab: undefined })
      }
    },
    [runId],
  )

  const resumableCount = sessions.filter((s) => Boolean(s.sessionId) || s.liveTurn).length
  const liveCount = sessions.filter((s) => s.liveTurn || s.activeFollowup || s.status === 'running').length

  return (
    <div className="sv-page">
      <div className="sv-topbar">
        {toolbar}
        <div className="sv-stats">
          <span><b className="num">{sessions.length}</b> 个 Agent</span>
          <span className="faint">·</span>
          <span><b className="num">{resumableCount}</b> 个带原会话</span>
          {liveCount > 0 && (
            <>
              <span className="faint">·</span>
              <span className="sv-live-count"><b className="num">{liveCount}</b> 个活跃</span>
            </>
          )}
        </div>
        <span style={{ flex: 1 }} />
        <Segmented<Filter>
          size="sm"
          ariaLabel="筛选节点会话"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: '全部', count: sessions.length },
            { value: 'active', label: '有会话' },
          ]}
        />
      </div>

      <div className={`sv-split${inspectorPresence.mounted ? ' has-inspector' : ''}`}>
        <aside className="sv-rail" aria-label="工作流 Agent 会话列表">
          {listQuery.error && <ErrorState error={listQuery.error} onRetry={listQuery.reload} />}
          {listQuery.data === undefined && !listQuery.error && (
            <div className="sv-loading">
              <Skeleton h={54} />
              <Skeleton h={54} />
              <Skeleton h={54} />
            </div>
          )}
          {listQuery.data !== undefined && visible.length === 0 && (
            <EmptyState
              compact
              icon={MessagesSquare}
              title="没有匹配的 Agent 会话"
              body={filter === 'active' ? '切回「全部」可查看尚未产生消息的节点。' : '本次运行不包含 Agent 节点。'}
            />
          )}
          {visible.length > 0 && (
            <ul className="sv-list">
              {visible.map((s) => {
                const on = s.nodeId === activeId
                const live = Boolean(s.activeFollowup || s.liveTurn || s.status === 'running')
                const total = s.messageCount + s.followupCount * 2
                const tip = [
                  s.title,
                  s.harness && s.sessionId
                    ? `${harnessDisplayName(s.harness)} (${s.harness}) · ${s.sessionId}`
                    : s.harness
                      ? harnessDisplayName(s.harness)
                      : undefined,
                  s.deviceId && `设备 ${s.deviceId}`,
                  s.lastActivityAt && fmtTime(s.lastActivityAt),
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <li key={s.nodeId}>
                    <button
                      type="button"
                      className={`sv-item pressable${on ? ' active' : ''}`}
                      aria-current={on ? 'true' : undefined}
                      title={tip}
                      onClick={() => setQuery({ node: s.nodeId, dtab: undefined })}
                    >
                      <AgentMark {...markOf(live ? 'running' : s.status)} role={s.role} size={22} />
                      <div className="sv-item-body">
                        <div className="sv-item-head">
                          <span className="sv-item-title truncate">{s.title}</span>
                          <StatusBadge meta={s.activeFollowup ? NODE_STATUS.running : nodeStatusMeta(s.status, s.waiting)} subtle />
                        </div>
                        <div className="sv-item-foot">
                          <span className="sv-item-sub">
                            {s.activeFollowup ? (
                              <span className="sv-badge" data-tone="running">续聊中</span>
                            ) : s.liveTurn ? (
                              <span className="sv-badge" data-tone="running">{s.waitingUntil ? '等追问' : '实时插话'}</span>
                            ) : s.sessionId ? (
                              <span className="sv-badge" data-tone="ready">原会话</span>
                            ) : (
                              <span className="sv-badge">上下文</span>
                            )}
                            {s.harness && (
                              <span className="sv-harness truncate">
                                <AgentIcon harness={s.harness} size={13} />
                                <span className="truncate">{harnessDisplayName(s.harness)}</span>
                              </span>
                            )}
                            {s.deviceId && (
                              <span className="sv-item-dev truncate">
                                <Laptop size={11} aria-hidden />
                                {s.deviceId}
                              </span>
                            )}
                            {total > 0 && <span className="sv-count num">{total} 条</span>}
                          </span>
                          {s.lastActivityAt && <span className="faint mono num sv-time">{shortClock(s.lastActivityAt)}</span>}
                        </div>
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </aside>

        <main className="sv-main">
          {!activeId ? (
            <EmptyState icon={MessagesSquare} title="选择一个 Agent 节点" body="从左侧任选一个工作流节点，即可查看过程并继续与该 Agent 对话。" />
          ) : nodeQuery.error && !nodeData ? (
            <ErrorState error={nodeQuery.error} onRetry={nodeQuery.reload} />
          ) : !nodeData ? (
            <div className="sv-main-skeleton">
              <Skeleton w="40%" h={18} />
              <Skeleton w="100%" h={72} />
              <Skeleton w="80%" h={72} />
            </div>
          ) : (
            <div key={`${runId}/${activeId}`} className="sv-main-stage view-fade">
              <NodeSessionTab
                d={nodeData}
                runId={runId}
                requirementId={detail.run.requirementId}
                fullPage
                delivery={delivery}
                childRuns={childRuns}
                siblingNodes={detail.graph.nodes}
                inspectorTab={inspectorTab}
                onSelectInspectorTab={handleSelectInspectorTab}
                onInspectorModel={handleInspectorModel}
              />
            </div>
          )}
        </main>

        {inspectorPresence.mounted && shownInspectorTab && shownInspectorNodeId && (
          <>
            <div
              className="sv-inspector-scrim presence-scrim"
              data-state={inspectorPresence.state}
              aria-hidden
              onClick={() => setInspectorTab(null)}
            />
            <aside
              className="sv-inspector-pane"
              data-state={inspectorPresence.state}
              aria-label="当前节点工作台检视面板"
            >
              {nodeData && activeInspectorModel ? (
                <SessionInspector
                  runId={runId}
                  requirementId={detail.run.requirementId}
                  nodeId={shownInspectorNodeId}
                  nodeTitle={nodeData.title || activeSummary?.title || 'Agent'}
                  detail={nodeData}
                  model={activeInspectorModel}
                  activeTab={shownInspectorTab}
                  highlightId={inspectorHighlight.id}
                  highlightNonce={inspectorHighlight.nonce}
                  onTabChange={(tab) => setInspectorTab(tab)}
                  onClose={() => setInspectorTab(null)}
                  onNavigateSubagent={handleNavigateSubagent}
                />
              ) : (
                <div className="sv-inspector-skeleton">
                  <Skeleton w="68%" h={20} />
                  <Skeleton w="100%" h={76} />
                  <Skeleton w="100%" h={76} />
                </div>
              )}
            </aside>
          </>
        )}
      </div>
    </div>
  )
}
