import { useState } from 'react'
import { ChevronRight, GitBranch, MessageSquareMore, Layers, Workflow } from 'lucide-react'
import type { RunSummary } from '@taktflow/core'
import { invalidate, useSource } from '../../api'
import { TierGlyph } from '../../components/tier-glyph'
import { EmptyState, Segmented, SkeletonRows, StatusBadge, toast, useFlashRows, useStagger } from '../../components/ui'
import { durationBetween, fmtCost, fmtDate, fmtDuration, fmtRelative, fmtTokens, totalTokens } from '../../lib/format'
import { Link, navigate } from '../../lib/router'
import { runStatusMeta } from '../../lib/status'

type RunRole = 'primary' | 'subflow' | 'btw'
type RunsView = 'grouped' | 'primary' | 'subflow' | 'btw' | 'all'

function classify(run: RunSummary, primaryWorkflowId?: string, primaryRunId?: string): RunRole {
  if (run.role) return run.role
  if (run.kind === 'task' || run.workflowId === 'lead' || run.workflowId.startsWith('task:')) return 'btw'
  if (primaryRunId && run.runId === primaryRunId) return 'primary'
  if (primaryWorkflowId && run.workflowId !== primaryWorkflowId) return 'subflow'
  return 'primary'
}

const ROLE_LABEL: Record<RunRole, string> = {
  primary: '主流程',
  subflow: '子流程',
  btw: 'BTW 会话',
}

function btwLabel(r: RunSummary): string {
  if (r.workflowId === 'lead') return 'Lead 协调回合'
  return `临时任务${r.origin?.title ? `：${r.origin.title}` : ''}`
}

/** 运行列表：按主流程 / 子流程 / BTW 会话三层展示，默认折叠高频 BTW 噪音。 */
export function RunsTab({
  runs: given,
  reqId,
  primaryWorkflowId,
  primaryRunId,
  onChanged,
}: {
  runs?: RunSummary[]
  reqId?: string
  primaryWorkflowId?: string
  primaryRunId?: string
  onChanged?: () => void
}) {
  const ds = useSource()
  const [view, setView] = useState<RunsView>('grouped')
  const [btwOpen, setBtwOpen] = useState(false)
  const [promoting, setPromoting] = useState<string | null>(null)
  const runs = given && [...given].sort((a, b) => (b.startedAt ?? b.runId).localeCompare(a.startedAt ?? a.runId))
  const priced = runs?.some((r) => r.usage.costUsd) ?? false
  const st = useStagger(runs?.length ?? 0)
  const flash = useFlashRows((runs ?? []).map((r) => r.runId))

  if (!runs) return <div className="card"><SkeletonRows rows={3} /></div>
  if (runs.length === 0)
    return (
      <div className="card">
        <EmptyState
          icon={GitBranch}
          title="还没有运行"
          body="点页头的「启动主流程」，或在群聊里告诉 Lead（每个需求的协调 Agent）开始，也可以让管家按选好的流程启动第一次运行。"
          action={reqId ? <Link to={`/req/${reqId}?tab=chat&compose=${encodeURIComponent('@lead 开始')}`} className="btn btn-sm btn-primary">去群聊</Link> : undefined}
          stewardAsk={reqId ? `帮我启动 ${reqId} 的第一次运行` : undefined}
          stewardContext={reqId ? [{ type: 'requirement', id: reqId, label: reqId }] : undefined}
        />
      </div>
    )

  const primaryRuns = runs.filter((r) => classify(r, primaryWorkflowId, primaryRunId) === 'primary')
  const subflowRuns = runs.filter((r) => classify(r, primaryWorkflowId, primaryRunId) === 'subflow')
  const btwRuns = runs.filter((r) => classify(r, primaryWorkflowId, primaryRunId) === 'btw')
  const leadTurns = btwRuns.filter((r) => r.workflowId === 'lead').length
  const taskRuns = btwRuns.length - leadTurns
  const btwTokens = btwRuns.reduce((sum, r) => sum + totalTokens(r.usage), 0)

  async function promoteToPrimary(r: RunSummary) {
    if (!reqId || promoting) return
    setPromoting(r.runId)
    try {
      await ds.updateRequirement(reqId, {
        primaryWorkflowId: r.workflowId,
        primaryRunId: r.runId,
        reason: `将 ${r.workflowId}（${r.runId}）设为需求主流程`,
      })
      onChanged?.()
      invalidate()
      toast('已设为主流程', { body: `顶部阶段条与需求终态已切换到 ${r.workflowTitle ?? r.workflowId}` })
    } catch (e) {
      toast('设为主流程失败', { tone: 'failed', body: (e as Error).message })
    } finally {
      setPromoting(null)
    }
  }

  function renderTable(list: RunSummary[], showRoleChip: boolean) {
    if (list.length === 0) {
      return <div className="runs-empty faint">这一分类下还没有运行记录。</div>
    }
    return (
      <table className="table">
        <thead>
          <tr>
            <th>运行</th>
            <th>状态</th>
            <th style={{ width: '26%' }}>进度（节点）</th>
            <th>开始</th>
            <th className="r">耗时</th>
            <th className="r">Token</th>
            {priced && <th className="r">成本</th>}
          </tr>
        </thead>
        <tbody>
          {list.map((r, i) => {
            const role = classify(r, primaryWorkflowId, primaryRunId)
            const isMainActive = r.runId === primaryRunId
            const pct = r.progress.total ? r.progress.done / r.progress.total : 0
            const failPct = r.progress.total ? r.progress.failed / r.progress.total : 0
            return (
              <tr
                key={r.runId}
                className={`clickable ${isMainActive ? 'runs-row-main' : ''} ${st(i).className ?? ''} ${flash(r.runId)}`}
                style={st(i).style}
                onClick={() => navigate(`/run/${r.runId}`)}
              >
                <td>
                  <div className="runs-row-head">
                    <span className="mono" style={{ fontWeight: 560 }}>{r.runId}</span>
                    {showRoleChip && <span className={`chip runs-role-chip ${role}`}>{ROLE_LABEL[role]}</span>}
                    {isMainActive && <span className="chip runs-current-chip">当前主运行</span>}
                    {role === 'subflow' && reqId && (
                      <button
                        type="button"
                        className="runs-promote-btn"
                        disabled={promoting === r.runId}
                        onClick={(e) => { e.stopPropagation(); void promoteToPrimary(r) }}
                        title="把这条子流程提升为需求主流程"
                      >
                        设为主流程
                      </button>
                    )}
                  </div>
                  <div className="run-sub faint">
                    {r.tier && <TierGlyph tier={r.tier} size={12} />}
                    {r.workflowTitle && role !== 'btw' && <span className="runs-wf-title">{r.workflowTitle}</span>}
                    <span className="mono">{r.workflowId}</span>
                    {role === 'btw' && <span title={r.origin?.title}>· {btwLabel(r)}</span>}
                    {r.parentRunId && <span className="mono">· 父运行 {r.parentRunId}</span>}
                  </div>
                </td>
                <td>
                  <StatusBadge meta={runStatusMeta(r.status, r.interrupted)} />
                </td>
                <td>
                  <div className="run-progress">
                    <span className="run-progress-bar">
                      <span style={{ width: `${pct * 100}%` }} />
                      <span className="fail" style={{ width: `${failPct * 100}%` }} />
                    </span>
                    <span className="mono num faint">
                      {r.progress.done}/{r.progress.total}
                    </span>
                  </div>
                </td>
                <td title={fmtDate(r.startedAt)}>{fmtRelative(r.startedAt)}</td>
                <td className="r mono">{fmtDuration(durationBetween(r.startedAt, r.endedAt) ?? 0)}</td>
                <td className="r mono">{fmtTokens(totalTokens(r.usage))}</td>
                {priced && <td className="r mono">{fmtCost(r.usage.costUsd)}</td>}
              </tr>
            )
          })}
        </tbody>
      </table>
    )
  }

  const showBtwList = btwOpen || btwRuns.length <= 3

  return (
    <div className="runs-wrap">
      <div className="runs-toolbar">
        <Segmented<RunsView>
          value={view}
          onChange={setView}
          options={[
            { value: 'grouped', label: '分层视图' },
            { value: 'primary', label: `主流程 ${primaryRuns.length}` },
            { value: 'subflow', label: `子流程 ${subflowRuns.length}` },
            { value: 'btw', label: `BTW 会话 ${btwRuns.length}` },
            { value: 'all', label: `全部 ${runs.length}` },
          ]}
        />
        <span className="runs-toolbar-hint faint">
          主流程决定需求进度与结束；子流程和 BTW 会话独立留痕，不覆盖主线。
        </span>
      </div>

      {view === 'grouped' ? (
        <div className="runs-groups">
          <section className="card runs-section runs-section-primary">
            <div className="runs-section-head">
              <Workflow aria-hidden />
              <b>主流程运行</b>
              {primaryWorkflowId && <span className="chip mono">{primaryWorkflowId}</span>}
              <span className="num faint">{primaryRuns.length}</span>
              <span className="runs-section-note faint">主流程正常结束即代表需求结束</span>
            </div>
            {renderTable(primaryRuns, false)}
          </section>

          {subflowRuns.length > 0 && (
            <section className="card runs-section">
              <div className="runs-section-head">
                <Layers aria-hidden />
                <b>子流程 / 辅助运行</b>
                <span className="num faint">{subflowRuns.length}</span>
                <span className="runs-section-note faint">专项验证或补跑流程，不覆盖顶部主流程阶段条</span>
              </div>
              {renderTable(subflowRuns, false)}
            </section>
          )}

          {btwRuns.length > 0 && (
            <section className="card runs-section runs-section-btw">
              <button
                type="button"
                className="runs-btw-toggle"
                aria-expanded={showBtwList}
                onClick={() => setBtwOpen((o) => !o)}
              >
                <ChevronRight className="art-kind-chev" aria-hidden />
                <MessageSquareMore aria-hidden />
                <b>BTW / 临时会话与任务</b>
                <span className="num faint">{btwRuns.length}</span>
                <span className="runs-section-note faint">
                  {leadTurns > 0 ? `Lead 协调 ${leadTurns} 次` : ''}
                  {leadTurns > 0 && taskRuns > 0 ? ' · ' : ''}
                  {taskRuns > 0 ? `临时任务 ${taskRuns} 次` : ''}
                  {btwTokens > 0 ? ` · 合计 ${fmtTokens(btwTokens)} tokens` : ''}
                </span>
              </button>
              {showBtwList && renderTable(btwRuns, false)}
            </section>
          )}
        </div>
      ) : (
        <div className="card">
          {renderTable(
            view === 'primary' ? primaryRuns : view === 'subflow' ? subflowRuns : view === 'btw' ? btwRuns : runs,
            view === 'all',
          )}
        </div>
      )}
    </div>
  )
}
