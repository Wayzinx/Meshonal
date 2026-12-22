import { lazy, Suspense, useRef, useState } from 'react'
import { BarChart3, FlaskConical, Gauge, GitBranch, MoreHorizontal, Plus, TrendingUp, TrendingDown } from 'lucide-react'
import type { NodeScorecard } from '@meshonal/core'
import { useAsync, type ScorecardBy } from '../../api'
import { useCrumbs } from '../../components/layout'
import { ErrorState, Menu, PageHeader, Segmented, SkeletonRows, TabPanel, Tabs, useStewardSuggestions } from '../../components/ui'
import { setQuery, useLocation } from '../../lib/router'
import { NewRunDialog } from './new-run-dialog'
import { QualityAlert } from './quality-alert'
import { RunDetail } from './run-detail'
import { RunsList } from './runs-list'
import { ScorecardDetail } from './scorecard-detail'
import { findCard, shortId } from './labels'
import { ScorecardTable } from './scorecard-table'
import { RsiTab } from './rsi-tab'
import { SuitesTab } from './suites-tab'
import './eval.css'
import './eval-runs.css'

const LabTab = lazy(() => import('./lab-tab'))

const BY: Array<{ value: ScorecardBy; label: string }> = [
  { value: 'node', label: '节点' },
  { value: 'recipe', label: '配方' },
  { value: 'skill', label: '技能' },
]

function Scorecards() {
  const { query } = useLocation()
  const by = (BY.some((b) => b.value === query.get('by')) ? query.get('by') : 'node') as ScorecardBy
  const q = useAsync((ds) => ds.scorecards(by), [by])
  const open = query.get('card') ?? query.get('node') ?? undefined
  const card: NodeScorecard | undefined = open ? findCard(q.data ?? [], open) : undefined
  const regressed = q.data?.filter((c) => c.regression?.suspected) ?? []
  const onlyRegressed = query.get('regressed') === '1' && regressed.length > 0
  return (
    <>
      <div className="ev-toolbar">
        <Segmented options={BY} value={by} size="sm" ariaLabel="成绩单维度" onChange={(v) => setQuery({ by: v === 'node' ? undefined : v, card: undefined, node: undefined })} />
        <span className="faint ev-toolbar-hint">从事件与产物直接计算，零 token；缺陷只有人确认归因后才计入逃逸与检出率。</span>
        <span style={{ flex: 1 }} />
        {regressed.length > 0 && (
          <button
            type="button"
            className="sc-regress sc-regress-btn"
            aria-pressed={onlyRegressed}
            title={`${regressed.map((c) => `${c.label}：${c.regression?.reason}`).join('\n')}\n${onlyRegressed ? '点击显示全部节点' : '点击只看这些节点'}`}
            onClick={() => setQuery({ regressed: onlyRegressed ? undefined : '1' })}
          >
            <TrendingDown aria-hidden />
            {onlyRegressed ? `只看 ${regressed.length} 项疑似退化 · 显示全部` : `${regressed.length} 项疑似退化`}
          </button>
        )}
      </div>
      <div className="card">{q.error && !q.data ? <ErrorState error={q.error} onRetry={q.reload} /> : <ScorecardTable cards={onlyRegressed ? regressed : q.data} by={by} onOpen={(k) => setQuery({ card: k, node: undefined })} />}</div>
      <ScorecardDetail card={card} onClose={() => setQuery({ card: undefined, node: undefined })} />
    </>
  )
}

function Runs() {
  const { query } = useLocation()
  const runId = query.get('run')
  const q = useAsync((ds) => ds.evalRuns(), [])
  const newTarget = query.get('new') ?? undefined
  const newOpen = query.has('new')
  const dialog = <NewRunDialog open={newOpen} initialTarget={newTarget && newTarget !== '1' ? newTarget : undefined} onClose={() => setQuery({ new: undefined })} />
  if (runId)
    return (
      <>
        <RunDetail key={runId} id={runId} />
        {dialog}
      </>
    )
  return (
    <>
      <div className="ev-toolbar">
        <span className="faint ev-toolbar-hint">在隔离环境里回放只读检查点样本，每个样本重复多次，按预先规定的发布门槛给结论；判分模型必须不同于被测模型。</span>
      </div>
      <div className="card">{q.error && !q.data ? <ErrorState error={q.error} onRetry={q.reload} /> : <RunsList runs={q.data} onNew={() => setQuery({ new: '1' })} />}</div>
      {dialog}
    </>
  )
}

type EvalTab = 'lab' | 'scorecards' | 'runs' | 'suites' | 'rsi'
/** 暂停开发的两块：不占页签，从「更多」进；地址照旧能打开。 */
const PAUSED: Array<{ id: EvalTab; label: string; icon: typeof Gauge }> = [
  { id: 'suites', label: '基准套件', icon: Gauge },
  { id: 'rsi', label: '自我进化 (RSI)', icon: TrendingUp },
]

/** /eval：评测页（docs/design/20 §6）——任务评测、成绩单与评测运行。从运行页、流水线页的回归用例和 ⌘K 进来，不占侧栏。 */
export function EvalPage() {
  const { query } = useLocation()
  const more = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState(false)
  const rawTab = query.get('tab')
  const tab: EvalTab = rawTab === 'lab' || rawTab === 'runs' || rawTab === 'rsi' || rawTab === 'suites' ? rawTab
    : rawTab === 'scorecards' || ['card', 'by', 'regressed', 'node'].some(k => query.has(k)) ? 'scorecards' : 'lab'
  const suggestions = useStewardSuggestions('eval')
  const regressed = useAsync((ds) => tab === 'lab' ? Promise.resolve(0) : ds.scorecards('node').then((cs) => cs.filter((c) => c.regression?.suspected).length).catch(() => 0), [tab === 'lab'])
  const open = (t: string) => setQuery({ tab: t, baseline: undefined, metric: undefined, run: undefined, card: undefined, node: undefined, by: undefined, new: undefined, regressed: undefined, suite: undefined, case: undefined,
    runId: undefined, nodeId: undefined, threadId: undefined, messageId: undefined, scope: undefined, invocation: undefined, toolSeq: undefined, answer: undefined, step: undefined, report: undefined,
    fromReport: undefined, variant: undefined, repeat: undefined })
  useCrumbs([{ label: '流水线', to: '/workflows' }, { label: '评测', to: tab === 'runs' && query.get('run') ? '/eval?tab=runs' : undefined }, ...(query.get('run') ? [{ label: <span className="mono">{shortId(query.get('run')!)}</span> }] : [])], [tab, query.get('run')])
  return (
    <div className="page ev-page">
      <PageHeader
        title="评测"
        description={
          tab === 'lab' ? '查看本次指标，定位异常步骤，修改后与原结果对比。' : regressed.data
            ? `${regressed.data} 个节点疑似退化。改了技能或 prompt，用回放评测和基线配对比较，看清是不是真的变好。`
            : '节点、配方与技能的成绩单；改了技能或 prompt，用回放评测和基线配对比较，看清是不是真的变好。'
        }
        suggestions={tab === 'lab' ? undefined : suggestions}
        actions={
          <>
            {tab !== 'lab' && <button className="btn btn-primary" onClick={() => setQuery({ tab: 'runs', run: undefined, new: '1', suite: undefined, case: undefined })}>
              <Plus />
              新建评测
            </button>}
            <button ref={more} type="button" className="btn btn-icon" aria-label="更多评测功能" title="更多评测功能" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(true)}><MoreHorizontal aria-hidden /></button>
            <Menu open={menu} onClose={() => setMenu(false)} anchor={more} placement="bottom-end" ariaLabel="更多评测功能"
              items={PAUSED.map(({ id, label, icon }, i) => ({ id, label, icon, section: i === 0 ? '暂停开发，仍可查看' : undefined, checked: tab === id, onSelect: () => open(id) }))} />
          </>
        }
      />
      <Tabs
        value={tab}
        onChange={open}
        tabs={[
          { id: 'lab', label: '任务评测', icon: GitBranch },
          { id: 'scorecards', label: '历史成绩单', icon: BarChart3 },
          { id: 'runs', label: '评测运行', icon: FlaskConical },
          ...PAUSED.map((t) => ({ ...t, hidden: tab !== t.id })),
        ]}
      />
      <TabPanel key={tab} className="eval-body">
        <QualityAlert what="成绩单的逃逸与检出率、样本和评测结论" />
        {tab === 'lab' ? <Suspense fallback={<SkeletonRows />}><LabTab /></Suspense> : tab === 'runs' ? <Runs /> : tab === 'rsi' ? <RsiTab /> : tab === 'suites' ? <SuitesTab /> : <Scorecards />}
      </TabPanel>
    </div>
  )
}
