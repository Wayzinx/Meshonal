import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { FileDiff, Laptop, MessagesSquare, X } from 'lucide-react'
import type { RunDetail } from '@meshonal/core'
import { useAsync } from '../../api'
import { AgentMark, markOf } from '../../components/agent-mark'
import { EmptyState, ErrorState, Segmented, Skeleton, StatusBadge } from '../../components/ui'
import { fmtTime } from '../../lib/format'
import { setQuery } from '../../lib/router'
import { NODE_STATUS } from '../../lib/status'
import { ChangesCard } from './changes/changes-card'
import { NodeSessionTab } from './node-session'
import './sessions-view.css'

type Filter = 'all' | 'active'

function shortId(id: string) {
  return id.length > 14 ? `${id.slice(0, 10)}…` : id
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
  const [diffOpen, setDiffOpen] = useState(false)
  const listQuery = useAsync((ds) => ds.runSessions(runId), [runId, liveTick, detail.run.status])
  const sessions = listQuery.data ?? []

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

  const activeSummary = sessions.find((s) => s.nodeId === activeId)
  const nodeQuery = useAsync(
    (ds) => (activeId ? ds.node(runId, activeId) : Promise.resolve(undefined)),
    [runId, activeId, liveTick, activeSummary?.status],
  )

  const nodeData = nodeQuery.data
  const hasDiff = Boolean(nodeData?.changes?.files.length)
  const showDiffPane = diffOpen && hasDiff && Boolean(activeId)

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

      <div className={`sv-split${showDiffPane ? ' has-diff' : ''}`}>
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
                const total = s.messageCount + s.followupCount * 2
                return (
                  <li key={s.nodeId}>
                    <button
                      type="button"
                      className={`sv-item${on ? ' active' : ''}`}
                      aria-current={on ? 'true' : undefined}
                      onClick={() => setQuery({ node: s.nodeId, dtab: undefined })}
                    >
                      <AgentMark {...markOf(s.activeFollowup ? 'running' : s.status)} role={s.role} size={24} />
                      <div className="sv-item-body">
                        <div className="sv-item-head">
                          <span className="sv-item-title truncate">{s.title}</span>
                          <StatusBadge meta={NODE_STATUS[s.status]} subtle />
                        </div>
                        <div className="sv-item-meta mono">
                          {s.harness && <span>{s.harness}</span>}
                          {s.sessionId && <span>{shortId(s.sessionId)}</span>}
                          {s.deviceId && (
                            <span className="sv-item-dev">
                              <Laptop size={11} aria-hidden />
                              {s.deviceId}
                            </span>
                          )}
                        </div>
                        <div className="sv-item-foot">
                          {s.activeFollowup ? (
                            <span className="sv-badge" data-tone="running">续聊中</span>
                          ) : s.liveTurn ? (
                            <span className="sv-badge" data-tone="running">{s.waitingUntil ? '等追问' : '实时插话'}</span>
                          ) : s.sessionId ? (
                            <span className="sv-badge" data-tone="ready">可续原会话</span>
                          ) : (
                            <span className="sv-badge">上下文续聊</span>
                          )}
                          {total > 0 && <span className="faint num">{total} 条</span>}
                          {s.lastActivityAt && <span className="faint mono sv-time">{fmtTime(s.lastActivityAt)}</span>}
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
            <NodeSessionTab
              key={`${runId}/${activeId}`}
              d={nodeData}
              runId={runId}
              fullPage
              diffOpen={showDiffPane}
              onToggleDiff={() => setDiffOpen((v) => !v)}
            />
          )}
        </main>

        {showDiffPane && nodeData?.changes && activeId && (
          <aside className="sv-diff-pane" aria-label="当前节点改动 Diff">
            <div className="sv-diff-head">
              <FileDiff size={14} aria-hidden />
              <b>节点改动</b>
              <button
                type="button"
                className="btn btn-xs btn-ghost btn-icon sv-diff-close"
                aria-label="收起改动面板"
                onClick={() => setDiffOpen(false)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="sv-diff-body">
              <ChangesCard runId={runId} nodeId={activeId} nodeTitle={nodeData.title} changes={nodeData.changes} limit={50} bare />
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
