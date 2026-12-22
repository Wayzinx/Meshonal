import { useState } from 'react'
import { CircleCheck, Inbox } from 'lucide-react'
import type { RequirementSummary } from '@meshonal/core'
import { requirementGroup, type RequirementGroup } from '@meshonal/core/outcome'
import { useAsync } from '../../api'
import { NeedList } from '../../components/need-list'
import { NewRequirementButton } from '../../components/requirement-create/button'
import { EmptyState, ErrorState, Segmented, Skeleton, SkeletonRows } from '../../components/ui'
import { Link } from '../../lib/router'
import { RequirementLanes } from '../requirement-lanes'
import { riskIndex } from '../requirements-risk'
import { homeLine } from './home-line'
import { SinceStrip } from './since-strip'
import { UsageStrip } from './usage-strip'
import '../overview.css'
import './home.css'

/** 空间首页输入框上方：空间名、一句现状、新建需求。 */
export function SpaceHomeHead() {
  const project = useAsync((ds) => ds.project(), [])
  const space = useAsync((ds) => ds.space(), [])
  return (
    <header className="home-head">
      <div className="home-head-main">
        <h1>{project.data?.name ?? <Skeleton w={160} h={22} />}</h1>
        <p>{project.data ? homeLine(project.data, space.data?.workflows.length) : <Skeleton w={200} h={12} />}</p>
      </div>
      <NewRequirementButton />
    </header>
  )
}

type Filter = 'all' | Exclude<RequirementGroup, 'archived'>
const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '进行中' },
  { value: 'blocked', label: '阻塞' },
  { value: 'review', label: '待验收' },
  { value: 'delivered', label: '已交付' },
  { value: 'draft', label: '未开始' },
]
/** 首页只露最该处理的几件，其余在待办页。 */
const NEEDS_SHOWN = 5

/**
 * 空间首页输入框下方：要我处理的事 → 每个需求走到哪、卡在哪、能不能准出 → 上次来过之后的进展 → 用量。
 * 待办只引用、不在这里处理：同一件事只有待办页一个处理入口（docs/design/48 §4）。
 */
export function SpaceHome() {
  const project = useAsync((ds) => ds.project(), [])
  // 质量日志状态读不到时不挡首页，只是用量条上不显示告警
  const quality = useAsync((ds) => ds.qualityStatus().catch(() => undefined), [])
  const [filter, setFilter] = useState<Filter>('all')
  const p = project.data
  if (project.error && !p) return <ErrorState error={project.error} onRetry={project.reload} />
  if (!p) return <HomeSkeleton />
  const needs = p.needs ?? []
  const match = (r: RequirementSummary, value: Filter) => value === 'all' || requirementGroup(r) === value
  const count = (value: Filter) => p.requirements.filter((r) => match(r, value)).length
  const rows = p.requirements.filter((r) => match(r, filter))
  return (
    <div className="home">
      <section className="card" aria-label="待办">
        <div className="card-head">
          <span className="card-title">待办</span>
          {needs.length > 0 && <span className="pending-pill num">{needs.length}</span>}
          <span className="spacer" />
          <Link to="/attention" className="btn btn-ghost btn-sm">{needs.length > NEEDS_SHOWN ? `看全部 ${needs.length} 件` : '打开待办'}</Link>
        </div>
        {needs.length ? <NeedList needs={needs.slice(0, NEEDS_SHOWN)} /> : (
          <p className="ov-clear"><CircleCheck aria-hidden />没有等你处理的事<span className="faint">审批、提案、跑不下去的流程、等验收的需求和风险都会出现在这里</span></p>
        )}
      </section>
      <section className="card ov-lanes" aria-label="需求进度">
        <div className="card-head">
          <span className="card-title">需求</span>
          <span className="spacer" />
          {p.requirements.length > 1 && (
            <Segmented<Filter> value={filter} onChange={setFilter} size="sm" ariaLabel="按状态筛选需求"
              options={FILTERS.map((f) => ({ ...f, count: count(f.value) })).filter((f) => f.value === 'all' || f.value === filter || f.count > 0)} />
          )}
          <Link to="/requirements" className="btn btn-ghost btn-sm">打开列表</Link>
        </div>
        {rows.length ? (
          <div key={filter} className="view-fade"><RequirementLanes rows={rows} risks={riskIndex(needs)} /></div>
        ) : (
          <EmptyState icon={Inbox} title="这个空间还没有需求" body="写下目标和验收标准，先存为草稿，或选一条流水线开始交付。"
            action={<><NewRequirementButton label="写第一个需求" /><Link to="/personal?drawer=guide" className="btn">快速上手</Link></>}
            stewardAsk="帮我把这周要做的事整理成需求" />
        )}
      </section>
      <SinceStrip />
      {p.totals.runs > 0 && <UsageStrip p={p} quality={quality.data} />}
    </div>
  )
}

function HomeSkeleton() {
  return (
    <div className="home" aria-busy="true">
      <div className="card"><SkeletonRows rows={2} gap={20} /></div>
      <div className="card"><SkeletonRows rows={3} gap={28} /></div>
    </div>
  )
}
