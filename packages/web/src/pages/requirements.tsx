import { Columns3, List, ListTodo, Search, SearchX, UserRound } from 'lucide-react'
import type { RequirementSummary } from '@meshonal/core'
import { useAsync, useMemberName } from '../api'
import { useCrumbs } from '../components/layout'
import { EmptyState, ErrorState, PageHeader, Segmented, Skeleton, SkeletonRows, useStewardSuggestions } from '../components/ui'
import { NewRequirementButton } from '../components/requirement-create/button'
import { actingUser } from '../lib/acting-user'
import { setQuery, useLocation } from '../lib/router'
import { RequirementsBoard } from './requirements-board'
import type { BoardCard } from './requirements-board-model'
import { inStatus, readView, sortPatch, sortRequirements, matchText, type ReqFilter, type ReqLayout } from './requirements-query'
import { riskIndex } from './requirements-risk'
import { RequirementsTable } from './requirements-table'
import './overview.css'

export function RequirementsPage() {
  const q = useAsync((ds) => ds.project(), [])
  const viewer = useAsync((ds) => ds.me().catch(() => undefined), [])
  const suggestions = useStewardSuggestions('requirements')
  const nameOf = useMemberName()
  const { query } = useLocation()
  const view = readView(query)
  useCrumbs([{ label: '需求' }], [])
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  const all = q.data?.requirements ?? []
  const risks = riskIndex(q.data?.needs)
  // "我"与待办页"我是"同一个人：选过就用选的，否则用服务端缺省身份
  const meId = actingUser() ?? viewer.data?.id
  const matches = (r: RequirementSummary, f: ReqFilter) => f === 'risk' ? risks.has(r.id) : inStatus(r, f)
  // 分段计数在"我负责的"与搜索之后算：各状态加起来等于"全部"
  const base = all.filter((r) => (!view.mine || (!!meId && r.owner === meId)) && matchText(r, view.text))
  const rows = sortRequirements(base.filter((r) => matches(r, view.filter)), view.sort, view.order)
  const count = (f: ReqFilter) => base.filter((r) => matches(r, f)).length
  const [active, review, blocked] = (['active', 'review', 'blocked'] as const).map((f) => all.filter((r) => inStatus(r, f)).length)
  const mineCount = meId ? all.filter((r) => r.owner === meId).length : 0
  const setFilter = (f: ReqFilter) => setQuery({ status: f === 'all' ? undefined : f })
  // 看板里不挂需求的卡片（总管提案、空间级风险、和总管的对话）只在没收窄时显示
  const onBoard = (card: BoardCard) => {
    if (!card.requirementId) return !view.mine && !view.text
    return base.some((r) => r.id === card.requirementId)
  }
  const narrowed = view.filter !== 'all' || view.mine || !!view.text
  // 列表和看板共用的两个收窄条件
  const people = (
    <>
      <button
        type="button"
        className="btn btn-sm req-mine"
        aria-pressed={view.mine}
        disabled={!meId}
        title={meId ? `只看负责人是 ${nameOf(meId)} 的需求（身份与待办页"我是"一致）` : '还不知道你是谁：去待办页选"我是"'}
        onClick={() => setQuery({ mine: view.mine ? undefined : '1' })}
      >
        <UserRound />
        我负责的
        <span className="num faint">{mineCount}</span>
      </button>
      <label className="req-search">
        <Search aria-hidden />
        <input className="input" type="search" placeholder="搜索 ID 或标题" aria-label="搜索需求" value={view.text} onChange={(e) => setQuery({ q: e.target.value || undefined })} />
      </label>
    </>
  )
  return (
    <div className="page">
      <PageHeader
        title="需求"
        description={q.data ? (all.length ? `${all.length} 个需求，${active} 个进行中${review ? `，${review} 个待验收` : ''}${blocked ? `，${blocked} 个阻塞` : ''}${risks.size ? `，${risks.size} 个有风险` : ''}` : '每个需求从这里开始交付') : <Skeleton w={220} h={12} style={{ marginTop: 6 }} />}
        actions={
          <>
            <Segmented<ReqLayout> value={view.layout} onChange={(layout) => setQuery({ view: layout === 'board' ? layout : undefined })} ariaLabel="看法"
              options={[{ value: 'list', label: '列表', icon: List }, { value: 'board', label: '看板', icon: Columns3 }]} />
            <NewRequirementButton />
          </>
        }
        suggestions={suggestions}
      />
      {view.layout === 'board' && q.data && all.length > 0 ? (
        <div className="board-box view-fade">
          <div className="board-toolbar">
            <span className="faint">只放还在进行的事；跑完的和历史的在列表里看。</span>
            <span className="spacer" />
            {people}
          </div>
          <RequirementsBoard matches={onBoard} />
        </div>
      ) : (
      <div className="card">
        {!q.data ? (
          <SkeletonRows rows={6} />
        ) : all.length === 0 ? (
          <EmptyState
            icon={ListTodo}
            title="还没有需求"
            body="写下要做的事，选好流程就能开始交付。"
            action={<NewRequirementButton label="新建需求" />}
            stewardAsk="帮我把这周要做的事拆成几个需求"
          />
        ) : (
          <>
            <div className="card-head req-toolbar">
              <Segmented<ReqFilter>
                value={view.filter}
                onChange={setFilter}
                size="sm"
                ariaLabel="按状态筛选"
                options={[
                  { value: 'all', label: '全部', count: base.length },
                  { value: 'active', label: '进行中', count: count('active') },
                  { value: 'review', label: '待验收', count: count('review') },
                  { value: 'blocked', label: '阻塞', count: count('blocked') },
                  { value: 'delivered', label: '已交付', count: count('delivered') },
                  { value: 'draft', label: '未开始', count: count('draft') },
                  ...(risks.size || view.filter === 'risk' ? [{ value: 'risk' as const, label: '有风险', count: count('risk') }] : []),
                ]}
              />
              <span className="spacer" />
              {people}
            </div>
            {rows.length ? (
              <RequirementsTable rows={rows} full risks={risks} sort={view} onSort={(key) => setQuery(sortPatch(view, key))} />
            ) : (
              <EmptyState
                compact
                icon={SearchX}
                title="这个筛选下没有需求"
                body={view.mine ? '你负责的需求里没有符合条件的。' : '换个状态或搜索词看看。'}
                action={narrowed ? <button type="button" className="btn btn-sm" onClick={() => setQuery({ status: undefined, mine: undefined, q: undefined })}>看全部</button> : undefined}
              />
            )}
          </>
        )}
      </div>
      )}
    </div>
  )
}
