import { useEffect, useRef, useState, type ReactNode } from 'react'
import { History, Inbox, UserRound } from 'lucide-react'
import type { AttentionItem, NeedItem, Proposal, RequirementSummary, SpaceMember } from '@meshonal/core'
import { invalidate, useAsync } from '../api'
import { AttentionCard } from '../components/attention-card'
import { useCrumbs } from '../components/layout'
import { NeedRow } from '../components/need-list'
import { ProposalCard } from '../components/steward/proposal-card'
import { EmptyState, ErrorState, PageHeader, Segmented, SelectMenu, Skeleton, SkeletonRows, StatusBadge, useFlashRows, useStagger, useStewardSuggestions } from '../components/ui'
import { Link, setQuery, useLocation } from '../lib/router'
import { actingUser, currentPlatformIdentity, setActingUser } from '../lib/acting-user'
import { reqBusy, reqStatusMeta } from '../lib/status'
import { useLiveReload } from '../lib/use-live-reload'
import { assignedTo, fallbackAssigneeOf } from './attention-assign'
import { RiskNeedRow } from './attention-risk-row'
import { attentionList, groupNeeds, type AttentionScope as Scope, type AttentionView as View } from './attention-target.js'
import './overview.css'

const SCOPE_KEY = 'meshonal.attention.scope'

function readPref(key: string): string | undefined {
  try {
    return window.localStorage.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}
function writePref(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* 隐私模式等：只是记不住选择 */
  }
}

/** 正在播确认动效的待办：期间暂停轮询，避免卡片离场到一半被新数据打断；整组只剩它时组一起收起。 */
function useResolving(data: unknown) {
  const active = useRef(new Set<string>())
  const [exiting, setExiting] = useState<ReadonlySet<string>>(() => new Set())
  // 等新数据落地再清掉离场标记，否则重新拉数途中分组会闪回来
  useEffect(() => {
    if (!active.current.size) setExiting((prev) => (prev.size ? new Set() : prev))
  }, [data])
  return {
    active,
    exiting,
    start: (id: string) => void active.current.add(id),
    exit: (group: string) => setExiting((prev) => new Set(prev).add(group)),
    finish: (id: string, group: string, failed?: boolean) => {
      active.current.delete(id)
      if (failed) setExiting((prev) => new Set([...prev].filter((key) => key !== group)))
    },
  }
}

/**
 * 待办（docs/design/48 §4）：空间里等人处理的事全在这一页——审批与提问、总管提案、跑不下去的流程、等验收的需求、风险，按需求归组。
 * 首页、侧栏角标、空间列表只引用同一份清单。?requestId= 单看一条；?scope=mine 只看派给我；?view=done 看处理过的审批。
 */
export function AttentionPage() {
  const { query } = useLocation()
  const [savedScope, setSavedScope] = useState<Scope>(() => (readPref(SCOPE_KEY) === 'mine' ? 'mine' : 'all'))
  const [meId, setMeState] = useState<string | undefined>(() => actingUser())
  const q = useAsync(async (ds) => {
    const [items, project, proposals, members, viewer] = await Promise.all([
      ds.attention(),
      ds.project(),
      ds.proposals('pending').catch(() => [] as Proposal[]),
      ds.space().then((s) => s.members).catch(() => [] as SpaceMember[]),
      ds.me().catch(() => undefined),
    ])
    return { items, needs: project.needs ?? [], reqs: project.requirements, proposals, members, viewer }
  }, [])
  const focused = query.has('requestId')
  useCrumbs(focused ? [{ label: '待办', to: '/attention' }, { label: '待办详情' }] : [{ label: '待办' }], [focused])
  const suggestions = useStewardSuggestions('attention')
  const flash = useFlashRows([...(q.data?.needs ?? []).map((n) => n.key), ...(q.data?.items ?? []).map((a) => a.requestId)])
  const resolving = useResolving(q.data)
  useLiveReload(q.reload, Boolean(q.data && (q.data.needs.length || q.data.reqs.some(reqBusy))), () => resolving.active.current.size > 0)
  const reqs = q.data?.reqs ?? []
  const members = q.data?.members ?? []
  // 默认身份取 GET /me（服务端在没有 x-meshonal-user 时用空间第一个 owner）；人可以改选"我是谁"
  const gateway = currentPlatformIdentity()?.mode === 'gateway'
  const me = gateway ? q.data?.viewer?.member : members.find((m) => m.id === meId) ?? members.find((m) => m.id === q.data?.viewer?.id) ?? q.data?.viewer?.member ?? members[0]
  const mineItem = (a: AttentionItem) => assignedTo(a, me, members, reqs)
  const list = attentionList(query, savedScope, { needs: q.data?.needs ?? [], items: q.data?.items ?? [], mineItem, mineNeed: (need) => !!me && need.assignees.includes(me.id) })
  const { view, scope, target } = list
  const pendingGroups = groupNeeds(list.pending)
  const st = useStagger(focused || view === 'done' ? 0 : pendingGroups.length)
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />

  const setScope = (next: Scope) => {
    setSavedScope(next)
    writePref(SCOPE_KEY, next)
    setQuery({ scope: next })
  }
  const setView = (next: View) => setQuery({ view: next === 'done' ? next : undefined })
  // 选择的身份同时作为请求头 x-meshonal-user 发给服务端：筛选"派给我"与审批 / 处置的审计记录是同一个人
  const setMe = (id: string) => (setMeState(id), setActingUser(id))
  const staleCount = list.pending.filter((need) => need.kind === 'attention' && q.data?.items.find((a) => a.requestId === need.ref)?.stale).length

  const card = (item: AttentionItem, group?: { id: string; last: boolean }) => (
    <div key={`${item.requestId}-${item.answeredAt ?? 'pending'}`} className={flash(item.requestId)}>
      <AttentionCard item={item} fallback={fallbackAssigneeOf(item, members, reqs)} collapseOnResolve={!!group}
        onWillResolve={resolving.start}
        onStartExit={() => group?.last && resolving.exit(group.id)}
        onFinishResolve={(id, failed) => resolving.finish(id, group?.id ?? '', failed)} />
    </div>
  )
  const renderNeeds = (groupId: string, needs: NeedItem[]) => {
    const rows: ReactNode[] = []
    for (const need of needs) {
      const item = need.kind === 'attention' ? q.data?.items.find((a) => a.requestId === need.ref) : undefined
      const proposal = need.kind === 'proposal' ? q.data?.proposals.find((p) => p.id === need.ref) : undefined
      if (item) rows.push(card(item, { id: groupId, last: needs.length === 1 }))
      else if (proposal) rows.push(<div key={need.key} className="att-proposal"><ProposalCard proposal={proposal} onChange={invalidate} /></div>)
      else rows.push(<ul key={need.key} className="need-list">{need.kind === 'risk' ? <RiskNeedRow need={need} className={flash(need.key)} /> : <NeedRow need={need} showRequirement={false} className={flash(need.key)} />}</ul>)
    }
    return rows
  }
  const answeredGroups = reqs.map((r) => ({ r, items: list.done.filter((a) => a.requirementId === r.id) })).filter((g) => g.items.length)
  const targetReq = target && reqs.find((r) => r.id === target.requirementId)

  const empty = !q.data ? undefined
    : focused ? (!targetReq || !target)
      : view === 'done' ? !answeredGroups.length : !pendingGroups.length

  return (
    <div className="page attention-page">
      <PageHeader
        title={focused ? '待办详情' : '待办'}
        description={
          !q.data ? (
            <Skeleton w={280} h={12} style={{ marginTop: 6 }} />
          ) : focused ? (
            !empty && target && (target.answeredAt ? '这项待办已处理，可在下方查看处理结果。' : mineItem(target) ? '这项待办已派给你。' : '这是空间待办，请核对负责人和处理依据。')
          ) : view === 'done' ? (
            `${scope === 'mine' ? '派给你的' : '当前空间的'}审批与提问里，已有 ${list.done.length} 项处理完毕。`
          ) : list.pending.length ? (
            `${scope === 'mine' ? '派给你' : '空间里共有'} ${list.pending.length} 件事等处理${staleCount ? `，其中 ${staleCount} 项审批对象已更新` : ''}。`
          ) : (
            scope === 'mine' ? '当前没有派给你的事。' : '当前空间没有等人处理的事。'
          )
        }
        suggestions={focused ? undefined : suggestions}
        actions={focused ? <button type="button" className="btn" onClick={() => setQuery({ requestId: undefined })}>返回待办列表</button> : (
          <Segmented<View>
            ariaLabel="处理状态"
            value={view}
            onChange={setView}
            options={[
              { value: 'pending', label: '待处理', count: list.pending.length },
              { value: 'done', label: '已处理' },
            ]}
          />
        )}
      />
      <div className="att-filter">
        {!focused && <Segmented<Scope>
          ariaLabel="派发范围"
          value={scope}
          onChange={setScope}
          options={[
            { value: 'all', label: '全部', count: list.allCount },
            { value: 'mine', label: '派给我', count: list.mineCount },
          ]}
        />}
        {gateway && q.data?.viewer && <span className="att-me"><UserRound />{q.data.viewer.name}</span>}
        {!gateway && members.length > 0 && (
          <span className="att-me">
            <UserRound aria-hidden />
            <span className="faint">我是</span>
            <SelectMenu size="sm" ariaLabel="选择我的身份" value={me?.id} onChange={setMe}
              options={members.map(m => ({ value: m.id, label: m.name, description: m.duties?.length ? m.duties.join(' / ') : undefined }))} />
          </span>
        )}
        <span style={{ flex: 1 }} />
        {!focused && view === 'pending' && staleCount > 0 && (
          <span className="att-stale-chip" title="审批对象之后有新版本">
            <History />
            {staleCount} 项审批对象已更新
          </span>
        )}
      </div>
      {!q.data ? (
        <div className="card">
          <SkeletonRows rows={4} gap={30} />
        </div>
      ) : empty && focused ? (
        <div className="card" role="status">
          <EmptyState
            title="未找到这项待办"
            body="请确认链接指向当前空间。待办或关联需求可能已移除，也可能超出了你的可见范围。"
            action={<button type="button" className="btn btn-primary" onClick={q.reload}>重新加载</button>}
          />
        </div>
      ) : empty ? (
        <div key={`${view}-${scope}-empty`} className="card view-fade">
          <EmptyState
            icon={Inbox}
            title={scope === 'mine' ? (view === 'pending' ? `没有派给 ${me?.name ?? '你'} 的事` : `${me?.name ?? '你'} 名下还没有处理过的事项`) : view === 'pending' ? '全部处理完了' : '还没有处理过的事项'}
            body={scope === 'mine' ? '审批按节点职责派发：与你的职责标签匹配时派给你；没有成员承担这项职责时，以及失败、验收、风险，都派给需求负责人。' : view === 'pending' ? '审批、提问、总管提案、跑不下去的流程、等验收的需求和风险都会出现在这里，左侧导航显示件数。' : '处理过的审批和回答会留在这里备查。'}
            action={scope === 'mine' ? <button className="btn btn-sm" onClick={() => setScope('all')}>看全部</button> : view === 'done' ? <button className="btn btn-sm" onClick={() => setView('pending')}>回到待处理</button> : undefined}
            stewardAsk={view === 'pending' ? '最近有哪些需求可能需要我拍板？' : undefined}
          />
        </div>
      ) : focused ? (
        <div className="att-groups"><section className="card"><GroupHead r={targetReq!} />{card(target!)}</section></div>
      ) : view === 'done' ? (
        <div key={`done-${scope}`} className="att-groups view-fade">
          {answeredGroups.map(({ r, items }) => (
            <section key={r.id} className="card"><GroupHead r={r} count={items.length} />{items.map((item) => card(item))}</section>
          ))}
        </div>
      ) : (
        <div key={`pending-${scope}`} className="att-groups view-fade">
          {pendingGroups.map(({ requirementId, needs }, i) => {
            const id = requirementId ?? 'space'
            const r = reqs.find((item) => item.id === requirementId)
            return (
              <div key={id} className="collapse-exit" data-exiting={resolving.exiting.has(id) || undefined}>
                <div>
                  <section className={`card ${st(i).className ?? ''}`} style={st(i).style}>
                    <GroupHead r={r} count={needs.length} />
                    {renderNeeds(id, needs)}
                  </section>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function GroupHead({ r, count }: { r?: RequirementSummary; count?: number }) {
  return (
    <div className="card-head att-group-head">
      {r ? (
        <>
          <Link to={`/req/${r.id}`} className="mono req-id">{r.id}</Link>
          <Link to={`/req/${r.id}`} className="card-title">{r.title}</Link>
          <StatusBadge meta={reqStatusMeta(r)} />
        </>
      ) : <span className="card-title">空间</span>}
      <span className="spacer" />
      {count !== undefined && <span className="faint num att-group-count">{count} 项</span>}
    </div>
  )
}
