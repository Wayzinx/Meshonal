import type { RequirementDetail } from '@meshonal/core'
import { useAsync } from '../../api'
import { useCrumbs } from '../../components/layout'
import { ErrorState, Segmented, Skeleton, TabPanel, Tabs } from '../../components/ui'
import { setQuery, useLocation } from '../../lib/router'
import { AcceptanceTab } from './acceptance-tab'
import { ActivityTab } from './activity-tab'
import { ArtifactsTab } from './artifacts-tab'
import { ChatTab } from './chat-tab'
import { Decisions } from './decisions'
import { DefectsTab } from './defects-tab'
import { RequirementHeader } from './header'
import { MetricsTab } from './metrics-tab'
import { OutcomeBar } from './outcome-bar'
import { PrimaryWorkflowCard } from './primary-workflow-card'
import { ReviewsTab } from './reviews-tab'
import { RunsTab } from './runs-tab'
import { DEFAULT_TAB, resolveTab, TAB_GROUPS } from './tab-groups'
import { TraceTab } from './trace-tab'
import './requirement.css'

function primaryRunIdOf(r?: RequirementDetail): string | undefined {
  if (!r) return undefined
  if (r.primaryRunId) return r.primaryRunId
  if (!r.latestRunId) return undefined
  if (!r.primaryWorkflowId) return r.latestRunId
  const matched = r.runs.find((item) => item.runId === r.latestRunId)
  return matched && matched.workflowId === r.primaryWorkflowId ? r.latestRunId : undefined
}

/** 需求页：上面固定三个结论（跑到哪、验收没有、能不能上线）和等你处理的事，下面四组内容。 */
export function RequirementPage({ id }: { id: string }) {
  const { tab, group } = resolveTab(useLocation().query.get('tab'))
  const q = useAsync((s) => s.requirement(id), [id])
  const r = q.data
  const mainRunId = primaryRunIdOf(r)
  // 主流程运行：顶部进度、预算与待处理只认主流程，不被子流程或 BTW 顶掉
  const primaryRun = useAsync((s) => (mainRunId ? s.run(mainRunId) : Promise.resolve(undefined)), [mainRunId])
  useCrumbs([{ label: '需求', to: '/requirements' }, { label: <span className="mono">{id}</span> }], [id])

  if (q.error && !r) return <ErrorState error={q.error} onRetry={q.reload} />

  const open = (next: string) => setQuery({ tab: next === DEFAULT_TAB ? undefined : next, path: undefined, v: undefined, defect: undefined })
  const counts: Record<string, number | undefined> = { artifacts: r?.artifacts.length, runs: r?.runs.length }

  return (
    <div className="page req-page">
      <header className="req-header cascade">
        <RequirementHeader id={id} detail={r} mainRunId={mainRunId} onChanged={q.reload} />
        {r ? <OutcomeBar r={r} mainRunId={mainRunId} onChanged={q.reload} /> : <Skeleton h={92} style={{ marginTop: 12 }} />}
        <Decisions requirementId={id} detail={r} run={primaryRun.data} budget={primaryRun.data?.budget} />
      </header>

      <Tabs value={group.id} onChange={open} tabs={TAB_GROUPS.map((item) => ({ id: item.id, label: item.label, icon: item.icon, count: counts[item.id] }))} />
      <TabPanel key={group.id} className="req-tab-body">
        {group.parts && (
          <Segmented className="req-parts" ariaLabel={`${group.label}里的内容`} value={tab} onChange={open} options={group.parts.map((part) => ({ value: part.id, label: part.label, icon: part.icon }))} />
        )}
        {tab === 'artifacts' && <ArtifactsTab id={id} detail={r} run={primaryRun.data} onChanged={q.reload} />}
        {tab === 'chat' && <ChatTab id={id} detail={r} onChanged={q.reload} />}
        {tab === 'runs' && (
          <div className="req-runs">
            {r && <PrimaryWorkflowCard r={r} run={primaryRun.data} mainRunId={mainRunId} onChanged={q.reload} />}
            <RunsTab runs={r?.runs} reqId={id} primaryWorkflowId={r?.primaryWorkflowId} primaryRunId={mainRunId} onChanged={q.reload} />
          </div>
        )}
        {tab === 'metrics' && <MetricsTab id={id} quality={r?.quality} />}
        {tab === 'activity' && <ActivityTab id={id} runs={r?.runs} />}
        {tab === 'acceptance' && <AcceptanceTab r={r} onChanged={q.reload} />}
        {tab === 'reviews' && <ReviewsTab id={id} />}
        {tab === 'defects' && <DefectsTab id={id} detail={r} />}
        {tab === 'trace' && <TraceTab id={id} />}
      </TabPanel>
    </div>
  )
}
