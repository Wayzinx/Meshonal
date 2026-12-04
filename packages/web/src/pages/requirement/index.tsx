import { useState } from 'react'
import { Activity, ArrowUpRight, Bug, ChartNoAxesColumn, ClipboardCheck, FolderOpen, GitBranch, MessagesSquare, Network, Play, Workflow } from 'lucide-react'
import { invalidate, useAsync, useSource } from '../../api'
import { useCrumbs } from '../../components/layout'
import { BudgetBar } from '../../components/budget-bar'
import { StageRail } from '../../components/stage-rail'
import type { RequirementDetail, RunDetail, RunSummary } from '@meshonal/core'
import { TierGlyph, TIER_LABEL } from '../../components/tier-glyph'
import { ErrorState, Skeleton, StatusDot, SuggestionChips, TabPanel, Tabs, toast, useStewardSuggestions } from '../../components/ui'
import { Link, navigate, setQuery, useLocation } from '../../lib/router'
import { NODE_STATUS, runStatusMeta } from '../../lib/status'
import { ActivityTab } from './activity-tab'
import { ArtifactsTab } from './artifacts-tab'
import { ChatTab } from './chat-tab'
import { Decisions } from './decisions'
import { DefectsTab } from './defects-tab'
import { RequirementHeader } from './header'
import { StartRunButton } from './header-actions'
import { MetricsTab } from './metrics-tab'
import { ReviewsTab } from './reviews-tab'
import { RunsTab } from './runs-tab'
import { TraceTab } from './trace-tab'
import { latestRun } from '../run/run-context'
import './requirement.css'

const CURRENT_VERB: Record<string, string> = { running: '主流程正在', waiting_human: '主流程等你处理', blocked: '主流程卡在', failed: '主流程卡在', stale: '主流程需要重跑' }

function primaryRunIdOf(r?: RequirementDetail): string | undefined {
  if (!r) return undefined
  if (r.primaryRunId) return r.primaryRunId
  if (!r.latestRunId) return undefined
  if (!r.primaryWorkflowId) return r.latestRunId
  const matched = r.runs.find((item) => item.runId === r.latestRunId)
  return matched && matched.workflowId === r.primaryWorkflowId ? r.latestRunId : undefined
}

function roleOfRun(run: RunSummary, primaryWorkflowId?: string, primaryRunId?: string): 'primary' | 'subflow' | 'btw' {
  if (run.role) return run.role
  if (run.kind === 'task' || run.workflowId === 'lead' || run.workflowId.startsWith('task:')) return 'btw'
  if (primaryRunId && run.runId === primaryRunId) return 'primary'
  if (primaryWorkflowId && run.workflowId !== primaryWorkflowId) return 'subflow'
  return 'primary'
}

/** 一句话状态（docs/design/19 §9）：只看主流程现在在哪、在干什么、要不要你出手。 */
function StatusLine({ r, run }: { r: RequirementDetail; run?: RunDetail }) {
  const stageIdx = r.stages.findIndex((s) => s.id === r.stage)
  const stage = stageIdx >= 0 ? r.stages[stageIdx] : undefined
  const tier = r.tier ?? run?.run.route?.tier
  const mainRunId = primaryRunIdOf(r)
  const sub = (
    <span className="req-summary-sub">
      {stage && (
        <>
          {stage.title} · 第 {stageIdx + 1} / {r.stages.length} 阶段
        </>
      )}
      {tier && (
        <>
          {stage && ' · '}
          <TierGlyph tier={tier} size={14} label={false} /> {TIER_LABEL[tier].title}
        </>
      )}
      {r.pendingAttention > 0 && <> · {r.pendingAttention} 项待你决策</>}
    </span>
  )
  if (r.status === 'delivered')
    return (
      <div className="req-summary">
        <StatusDot tone="success" />
        主流程已完成 · 需求已结束，共 {r.runs.length} 次运行
      </div>
    )
  const c = r.current
  if (c) {
    const tone = NODE_STATUS[c.status].tone
    return (
      <div className="req-summary">
        <span>
          <StatusDot tone={tone} pulse={c.status === 'running'} /> {CURRENT_VERB[c.status] ?? NODE_STATUS[c.status].label}{' '}
          <Link to={`/run/${c.runId}?node=${encodeURIComponent(c.nodeId)}`}>{c.title}</Link>
        </span>
        {sub}
      </div>
    )
  }
  if (!mainRunId) {
    const last = latestRun(r.runs)
    const lead = (
      <Link to={`/req/${r.id}?tab=chat&compose=${encodeURIComponent('@lead 开始')}`} title="Lead 是每个需求的协调 Agent，负责拆解需求、派活和启动流程">
        去群聊让 Lead 开始
      </Link>
    )
    if (!last)
      return (
        <div className="req-summary">
          <StatusDot tone="pending" />
          主流程尚未启动
          {r.status !== 'archived' && <span className="req-summary-sub">点右上角「启动流程」，或{lead}</span>}
        </div>
      )
    const st = runStatusMeta(last.status, last.interrupted)
    return (
      <div className="req-summary">
        <span>
          <StatusDot tone={st.tone} pulse={last.status === 'running'} /> {last.kind === 'task' ? (last.origin?.title ?? (last.workflowId === 'lead' ? 'Lead 回合' : '临时任务')) : '子流程'}
          {st.label}
        </span>
        <span className="req-summary-sub">
          主流程尚未启动 · <Link to={`/run/${last.runId}`}>{last.status === 'failed' || last.interrupted ? '查看原因 / 重试' : '查看运行'}</Link> · {lead}
        </span>
      </div>
    )
  }
  const st = run ? runStatusMeta(run.run.status, run.interrupted) : undefined
  return (
    <div className="req-summary">
      {st && <StatusDot tone={st.tone} />}
      主流程{st ? st.label : <Skeleton w={48} h={12} style={{ marginLeft: 4 }} />}
      {sub}
    </div>
  )
}

export function RequirementPage({ id }: { id: string }) {
  const ds = useSource()
  const { query } = useLocation()
  const tab = query.get('tab') ?? 'artifacts'
  const q = useAsync((s) => s.requirement(id), [id])
  const workflowsQ = useAsync((s) => s.workflows().catch(() => []), [])
  const r = q.data
  const mainRunId = primaryRunIdOf(r)
  // 主流程运行：顶部阶段条、预算条与"需要你决策"只认主流程，不被子流程或 BTW 顶掉
  const primaryRun = useAsync((s) => (mainRunId ? s.run(mainRunId) : Promise.resolve(undefined)), [mainRunId])
  const [switchingPrimary, setSwitchingPrimary] = useState(false)
  useCrumbs([{ label: '需求', to: '/requirements' }, { label: <span className="mono">{id}</span> }], [id])
  const suggestions = useStewardSuggestions('requirement', id)
  const contextSuggestions =
    r?.status === 'delivered'
      ? suggestions.some((s) => /卡在哪|什么时候交付/.test(s))
        ? ['总结本次交付', '查看变更影响面', '还有遗留风险吗？']
        : suggestions
      : suggestions

  if (q.error && !r) return <ErrorState error={q.error} onRetry={q.reload} />

  const workflows = workflowsQ.data ?? []
  const primaryWorkflowId = r?.primaryWorkflowId
  const primaryWorkflowTitle =
    r?.primaryWorkflowTitle
    ?? workflows.find((w) => w.id === primaryWorkflowId)?.title
    ?? primaryRun.data?.workflow.title
    ?? primaryWorkflowId

  const subflowCount = r ? r.runs.filter((item) => roleOfRun(item, r.primaryWorkflowId, mainRunId) === 'subflow').length : 0
  const btwCount = r ? r.runs.filter((item) => roleOfRun(item, r.primaryWorkflowId, mainRunId) === 'btw').length : 0
  const finalCount = r ? r.artifacts.filter((a) => Boolean(a.final)).length : 0

  async function switchPrimaryWorkflow(nextId: string) {
    if (!r || !nextId || nextId === r.primaryWorkflowId || switchingPrimary) return
    setSwitchingPrimary(true)
    try {
      await ds.updateRequirement(id, {
        primaryWorkflowId: nextId,
        primaryRunId: null,
        reason: `在需求页切换主流程为 ${nextId}`,
      })
      q.reload()
      invalidate()
      const nextTitle = workflows.find((w) => w.id === nextId)?.title ?? nextId
      toast('主流程已切换', { body: `需求主线已绑定为「${nextTitle}」` })
    } catch (e) {
      toast('切换主流程失败', { tone: 'failed', body: (e as Error).message })
    } finally {
      setSwitchingPrimary(false)
    }
  }

  return (
    <div className="page req-page">
      <header className="req-header cascade">
        <RequirementHeader id={id} detail={r} status={r ? <StatusLine r={r} run={primaryRun.data} /> : <Skeleton w={280} h={14} style={{ marginTop: 10 }} />} onChanged={q.reload} />
        {contextSuggestions.length > 0 && <SuggestionChips className="req-suggest" items={contextSuggestions} context={[{ type: 'requirement', id, label: id }]} />}
        <div className="card req-stage-card">
          <div className="req-stage-head">
            <span className="req-primary-badge" title="主流程完成即需求结束">
              <Workflow aria-hidden />
              主流程
            </span>
            {r && workflows.length > 0 ? (
              <select
                className="req-primary-select"
                aria-label="选择需求主流程"
                value={primaryWorkflowId ?? ''}
                disabled={switchingPrimary || r.status === 'archived'}
                onChange={(e) => void switchPrimaryWorkflow(e.target.value)}
              >
                {!primaryWorkflowId && <option value="">未绑定主流程（选择或启动后自动锁定）</option>}
                {primaryWorkflowId && !workflows.some((w) => w.id === primaryWorkflowId) && (
                  <option value={primaryWorkflowId}>{primaryWorkflowTitle ?? primaryWorkflowId}</option>
                )}
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.title}（{w.id}）
                  </option>
                ))}
              </select>
            ) : (
              <span className="req-primary-title truncate">{primaryWorkflowTitle ?? '尚未绑定主流程'}</span>
            )}
            <span style={{ flex: 1 }} />
            <div className="req-stage-side">
              {(subflowCount > 0 || btwCount > 0) && (
                <button
                  type="button"
                  className="req-sub-pill"
                  onClick={() => setQuery({ tab: 'runs' })}
                  title="子流程和 BTW 会话不影响顶部主流程进度，点击在运行页分层查看"
                >
                  {subflowCount > 0 && <span>子流程 {subflowCount}</span>}
                  {subflowCount > 0 && btwCount > 0 && <span className="faint">·</span>}
                  {btwCount > 0 && <span>BTW 会话 {btwCount}</span>}
                </button>
              )}
              {mainRunId ? (
                <Link to={`/run/${mainRunId}`} className="req-primary-run-link mono" title={`打开主流程运行 ${mainRunId}`}>
                  <Play aria-hidden />
                  {mainRunId}
                  <ArrowUpRight aria-hidden />
                </Link>
              ) : (
                r && r.status !== 'archived' && r.status !== 'delivered' && (
                  <StartRunButton r={r} onChanged={q.reload} label="启动主流程" />
                )
              )}
            </div>
          </div>
          {r ? (
            <StageRail
              stages={mainRunId ? r.stages : []}
              current={mainRunId ? r.current : undefined}
              empty={mainRunId ? '主流程没有划分阶段' : primaryWorkflowId ? `主流程「${primaryWorkflowTitle}」尚未运行，点击右上角启动` : r.runs.length ? '还没启动主流程（已有子流程/BTW 记录）' : '尚未启动主流程'}
              onStage={mainRunId ? (sid) => navigate(`/run/${mainRunId}?stage=${encodeURIComponent(sid)}`) : undefined}
            />
          ) : (
            <Skeleton h={28} />
          )}
          <BudgetBar embedded budget={primaryRun.data?.budget} runId={mainRunId} loading={(!r && q.loading) || (!!mainRunId && !primaryRun.data && !primaryRun.error)} />
        </div>
        <Decisions requirementId={id} detail={r} run={primaryRun.data} budget={primaryRun.data?.budget} />
      </header>

      <Tabs
        value={tab}
        onChange={(t) => setQuery({ tab: t === 'artifacts' ? undefined : t, path: undefined, v: undefined, defect: undefined })}
        tabs={[
          { id: 'artifacts', label: finalCount > 0 ? `公共产物 · ${finalCount} 最终版` : '公共产物', icon: FolderOpen, count: r?.artifacts.length },
          { id: 'chat', label: '群聊', icon: MessagesSquare },
          { id: 'reviews', label: '评审', icon: ClipboardCheck },
          { id: 'runs', label: '运行', icon: GitBranch, count: r?.runs.length },
          { id: 'trace', label: '追溯', icon: Network },
          { id: 'metrics', label: '度量', icon: ChartNoAxesColumn },
          { id: 'defects', label: '缺陷', icon: Bug },
          { id: 'activity', label: '动态', icon: Activity },
        ]}
      />
      <TabPanel key={tab} className="req-tab-body">
        {tab === 'artifacts' && <ArtifactsTab id={id} detail={r} run={primaryRun.data} onChanged={q.reload} />}
        {tab === 'chat' && <ChatTab id={id} detail={r} />}
        {tab === 'reviews' && <ReviewsTab id={id} />}
        {tab === 'runs' && <RunsTab runs={r?.runs} reqId={id} primaryWorkflowId={r?.primaryWorkflowId} primaryRunId={mainRunId} onChanged={q.reload} />}
        {tab === 'trace' && <TraceTab id={id} />}
        {tab === 'metrics' && <MetricsTab id={id} quality={r?.quality} />}
        {tab === 'defects' && <DefectsTab id={id} detail={r} />}
        {tab === 'activity' && <ActivityTab id={id} runs={r?.runs} />}
      </TabPanel>
    </div>
  )
}
