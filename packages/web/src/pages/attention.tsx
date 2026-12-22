import { useEffect, useRef, useState } from 'react'
import { History, Inbox, UserRound } from 'lucide-react'
import type { AttentionItem, SpaceMember } from '@meshonal/core'
import { useAsync } from '../api'
import { AttentionCard } from '../components/attention-card'
import { useCrumbs } from '../components/layout'
import { EmptyState, ErrorState, PageHeader, Segmented, SelectMenu, Skeleton, SkeletonRows, StatusBadge, useFlashRows, useStagger, useStewardSuggestions } from '../components/ui'
import { Link, setQuery, useLocation } from '../lib/router'
import { actingUser, currentPlatformIdentity, setActingUser } from '../lib/acting-user'
import { REQ_STATUS } from '../lib/status'
import { assignedTo, fallbackAssigneeOf } from './attention-assign'
import { attentionTarget, type AttentionScope as Scope, type AttentionView as View } from './attention-target.js'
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

export function AttentionPage() {
  const { query } = useLocation()
  const [savedScope, setSavedScope] = useState<Scope>(() => (readPref(SCOPE_KEY) === 'mine' ? 'mine' : 'all'))
  const [meId, setMeState] = useState<string | undefined>(() => actingUser())
  const q = useAsync(async (ds) => {
    const [items, reqs, members, viewer] = await Promise.all([
      ds.attention(),
      ds.requirements(),
      ds.space().then((s) => s.members).catch(() => [] as SpaceMember[]),
      ds.me().catch(() => undefined),
    ])
    return { items, reqs, members, viewer }
  }, [])
  const focused = query.has('requestId')
  useCrumbs(focused ? [{ label: '待办', to: '/attention' }, { label: '待办详情' }] : [{ label: '待办' }], [focused])
  const suggestions = useStewardSuggestions('attention')
  const allIds = (q.data?.items ?? []).map((a) => a.requestId)
  const flash = useFlashRows(allIds)
  const groupCount = q.data ? new Set((q.data.items ?? []).map((a) => a.requirementId)).size : 0
  const st = useStagger(groupCount)
  // 正在播确认 + 收起离场动效期间暂缓 6 秒后台轮询，避免打断卡片离场动画
  const resolvingRef = useRef(new Set<string>())
  const [exitingGroups, setExitingGroups] = useState<Set<string>>(() => new Set())
  // 等新数据真正落地后再清理已离场分组，避免 invalidate() 拉数途中分组闪回展开
  useEffect(() => {
    if (resolvingRef.current.size === 0) {
      setExitingGroups((prev) => (prev.size > 0 ? new Set() : prev))
    }
  }, [q.data])
  const reloadRef = useRef(q.reload)
  reloadRef.current = q.reload
  const hasActiveReq = Boolean(q.data?.reqs.some((r) => r.status === 'active') || q.data?.items.some(a => !a.answeredAt))
  useEffect(() => {
    if (!hasActiveReq) return
    const timer = setInterval(() => {
      if (!document.hidden && resolvingRef.current.size === 0) reloadRef.current()
    }, 6000)
    return () => clearInterval(timer)
  }, [hasActiveReq])
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />

  const setScope = (scope: Scope) => {
    setSavedScope(scope)
    writePref(SCOPE_KEY, scope)
    setQuery({ scope })
  }
  const setView = (view: View) => setQuery({ view: view === 'done' ? view : undefined })
  // 选择的身份同时作为请求头 x-meshonal-user 发给服务端：筛选"派给我"与审批 / 处置的审计记录是同一个人
  const setMe = (id: string) => (setMeState(id), setActingUser(id))
  const members = q.data?.members ?? []
  // 默认身份取 GET /me（服务端在没有 x-meshonal-user 时用空间第一个 owner）；人可以改选"我是谁"
  const gateway = currentPlatformIdentity()?.mode === 'gateway'
  const me = gateway ? q.data?.viewer?.member : members.find((m) => m.id === meId) ?? members.find((m) => m.id === q.data?.viewer?.id) ?? q.data?.viewer?.member ?? members[0]
  const all = q.data?.items ?? []
  const reqs = q.data?.reqs ?? []
  const mine = (a: AttentionItem) => assignedTo(a, me, members, reqs)
  const { view, scope, items, target, pending, allCount, mineCount } = attentionTarget(query, savedScope, all, mine)
  const pendingCount = pending.length
  const staleCount = pending.filter((a) => a.stale).length
  const groups = q.data ? q.data.reqs.map((r) => ({ r, items: items.filter((a) => a.requirementId === r.id) })).filter((g) => g.items.length) : []

  return (
    <div className="page attention-page">
      <PageHeader
        title={focused ? '待办详情' : '待办'}
        description={
          !q.data ? (
            <Skeleton w={280} h={12} style={{ marginTop: 6 }} />
          ) : focused ? (
            groups.length > 0 && target && (target.answeredAt ? '这项待办已处理，可在下方查看处理结果。' : mine(target) ? '这项待办已派给你。' : '这是空间待办，请核对负责人和处理依据。')
          ) : view === 'done' ? (
            `${scope === 'mine' ? '派给你的待办中' : '当前空间中'}已有 ${items.length} 项处理完毕。`
          ) : pendingCount ? (
            `${scope === 'mine' ? '派给你' : '全员共有'} ${pendingCount} 项待处理${staleCount ? `，其中 ${staleCount} 项审批对象已更新` : ''}。`
          ) : (
            scope === 'mine' ? '当前没有派给你的待办。' : '当前空间没有待处理事项。'
          )
        }
        suggestions={focused ? undefined : suggestions}
        actions={focused ? <button type="button" className="btn" onClick={() => setQuery({ requestId: undefined })}>返回待办列表</button> : (
          <Segmented<View>
            ariaLabel="处理状态"
            value={view}
            onChange={setView}
            options={[
              { value: 'pending', label: '待处理', count: pendingCount },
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
            { value: 'all', label: '全部', count: allCount },
            { value: 'mine', label: '派给我', count: mineCount },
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
      ) : focused && !groups.length ? (
        <div className="card" role="status">
          <EmptyState
            title="未找到这项待办"
            body="请确认链接指向当前空间。待办或关联需求可能已移除，也可能超出了你的可见范围。"
            action={<button type="button" className="btn btn-primary" onClick={q.reload}>重新加载</button>}
          />
        </div>
      ) : groups.length === 0 ? (
        <div key={`${view}-${scope}-empty`} className="card view-fade">
          <EmptyState
            icon={Inbox}
            title={scope === 'mine' ? (view === 'pending' ? `没有派给 ${me?.name ?? '你'} 的待办` : `${me?.name ?? '你'} 名下还没有处理过的事项`) : view === 'pending' ? '全部处理完了' : '还没有处理过的事项'}
            body={scope === 'mine' ? '按节点职责派发：节点的负责职责与你的职责标签匹配时派给你；没有成员承担这项职责时派给需求负责人。' : view === 'pending' ? '新的审批和问题会出现在这里，左侧导航也会显示数量。' : '处理过的审批和回答会留在这里备查。'}
            action={scope === 'mine' ? <button className="btn btn-sm" onClick={() => setScope('all')}>看全部待办</button> : view === 'done' ? <button className="btn btn-sm" onClick={() => setView('pending')}>回到待处理</button> : undefined}
            stewardAsk={view === 'pending' ? '最近有哪些需求可能需要我拍板？' : undefined}
          />
        </div>
      ) : (
        <div key={`${view}-${scope}`} className="att-groups view-fade">
          {groups.map(({ r, items }, i) => (
            <div key={r.id} className="collapse-exit" data-exiting={exitingGroups.has(r.id) || undefined}>
              <div>
                <section className={`card ${st(i).className ?? ''}`} style={st(i).style}>
                  <div className="card-head att-group-head">
                    <Link to={`/req/${r.id}`} className="mono req-id">
                      {r.id}
                    </Link>
                    <Link to={`/req/${r.id}`} className="card-title">
                      {r.title}
                    </Link>
                    <StatusBadge meta={REQ_STATUS[r.status]} />
                    <span className="spacer" />
                    <span className="faint num att-group-count">{items.length} 项</span>
                  </div>
                  {items.map((a) => (
                    <div key={`${a.requestId}-${a.answeredAt ?? 'pending'}`} className={flash(a.requestId)}>
                      <AttentionCard
                        item={a}
                        fallback={fallbackAssigneeOf(a, members, reqs)}
                        collapseOnResolve={!focused && view === 'pending'}
                        onWillResolve={(id) => {
                          resolvingRef.current.add(id)
                        }}
                        onStartExit={() => {
                          if (!focused && view === 'pending' && items.length === 1) {
                            setExitingGroups((prev) => new Set(prev).add(r.id))
                          }
                        }}
                        onFinishResolve={(id, failed) => {
                          resolvingRef.current.delete(id)
                          if (failed) {
                            setExitingGroups((prev) => {
                              if (!prev.has(r.id)) return prev
                              const next = new Set(prev)
                              next.delete(r.id)
                              return next
                            })
                          }
                        }}
                      />
                    </div>
                  ))}
                </section>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
