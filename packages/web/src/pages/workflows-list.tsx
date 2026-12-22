import { lazy, Suspense, useState } from 'react'
import { Crosshair, FlaskConical, Plus, Settings2, Workflow, Zap } from 'lucide-react'
import { useAsync } from '../api'
import { useCrumbs } from '../components/layout'
import { ErrorState, PageHeader, Skeleton, SkeletonRows, TabPanel, Tabs, useStewardSuggestions } from '../components/ui'
import { Link, setQuery, useLocation } from '../lib/router'
import { askSteward } from '../lib/ui-store'
import { WorkflowCreateDialog, WorkflowTable } from './workflows-list-table'
import { BeeGlyph } from '../components/identity'
import './workflows-list.css'

const AutomationsTab = lazy(() => import('./automations').then((m) => ({ default: m.AutomationsTab })))
const CasesTab = lazy(() => import('./eval/cases-tab').then((m) => ({ default: m.CasesTab })))

type Tab = 'workflows' | 'automations' | 'cases'
const TITLE: Record<Tab, string> = { workflows: '流水线', automations: '自动化', cases: '回归用例' }

/** /workflows：流水线、什么时候自动跑（自动化）、改动后拿什么验证（回归用例）。点进 /workflows/:id 编辑器。 */
export function WorkflowsListPage() {
  const { query } = useLocation()
  const raw = query.get('tab')
  const tab: Tab = raw === 'automations' || raw === 'cases' ? raw : 'workflows'
  useCrumbs(tab === 'workflows' ? [{ label: '流水线' }] : [{ label: '流水线', to: '/workflows' }, { label: TITLE[tab] }], [tab])
  const q = useAsync((ds) => ds.workflows(), [])
  const suggestions = useStewardSuggestions('workflows')
  const [creating, setCreating] = useState(false)
  const editable = q.data?.filter((w) => w.editable).length ?? 0
  const readonly = (q.data?.length ?? 0) - editable
  return (
    <div className="page wf-page wf-list-page">
      <PageHeader
        title="流水线"
        description={
          q.data ? (
            q.data.length ? (
              `${q.data.length} 条流水线，${editable} 条可以在画布上直接改${readonly ? `，${readonly} 条只读（打开后可转换）` : ''}。每次修改都留修订，可回滚。`
            ) : (
              '流水线决定需求怎么交付：先需求、再设计、再研发测试。'
            )
          ) : (
            <Skeleton w={320} h={12} style={{ marginTop: 6 }} />
          )
        }
        suggestions={tab === 'workflows' ? suggestions : undefined}
        actions={
          <>
            {tab === 'workflows' && (
              <>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => setCreating(true)}><Plus />新建 / 从模板添加</button>
                <button type="button" className="btn btn-sm" onClick={() => askSteward('帮我新建一条流水线：')}>
                  <BeeGlyph />
                  让总管帮我
                </button>
              </>
            )}
            {tab === 'cases' && <Link to="/eval?tab=scorecards" className="btn btn-sm"><FlaskConical />成绩单与评测</Link>}
            <Link to="/settings?tab=workflows" className="btn btn-sm btn-ghost">
              <Settings2 />
              空间设置
            </Link>
          </>
        }
      />
      <Tabs
        value={tab}
        ariaLabel="流水线分区"
        onChange={(t) => setQuery({ tab: t === 'workflows' ? undefined : t })}
        tabs={[
          { id: 'workflows', label: TITLE.workflows, icon: Workflow, count: q.data?.length },
          { id: 'automations', label: TITLE.automations, icon: Zap },
          { id: 'cases', label: TITLE.cases, icon: Crosshair },
        ]}
      />
      <TabPanel key={tab} className="wf-tab-body">
        <Suspense fallback={<div className="card"><SkeletonRows rows={4} /></div>}>
          {tab === 'automations' ? <AutomationsTab /> : tab === 'cases' ? <CasesTab /> : (
            <div className="card">{q.error && !q.data ? <ErrorState error={q.error} onRetry={q.reload} /> : <WorkflowTable workflows={q.data} onCreate={() => setCreating(true)} />}</div>
          )}
        </Suspense>
      </TabPanel>
      {creating && <WorkflowCreateDialog open onClose={() => setCreating(false)} />}
    </div>
  )
}
