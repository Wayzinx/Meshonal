import { useEffect, useRef, useState } from 'react'
import type { RunDetail, RunExecutionTrace, RunSummary } from '@meshonal/core'
import { ArrowRight, ChevronRight, Crosshair, ExternalLink, RefreshCw, RotateCw, Search, SlidersHorizontal } from 'lucide-react'
import { useAsync, useSource } from '../../api'
import { EmptyState, ErrorState, SelectMenu, SkeletonRows, StatusBadge, toast } from '../../components/ui'
import { Link, setQuery, useLocation } from '../../lib/router'
import { onTabReturn } from '../../lib/visible'
import { fmtDate, fmtDuration, fmtTokens } from '../../lib/format'
import { NODE_STATUS, runStatusMeta } from '../../lib/status'
import { GoalForm } from './metric-goals'
import { RerunDialog } from './task-rerun-dialog'
import { rerunDisabled } from './task-rerun'
import { difference, inspectRun, isBroken, isWorking, labelRun, newestFirst, sameTask, type Focus, type Goals, type MetricId, type NodeReading, type OutputRule, type Reading } from './task-metrics'
import './task-overview.css'

export type OpenNode = (runId: string, focus: Focus, rule?: OutputRule, edit?: boolean) => void

function useRunData(id?: string) {
  const detail = useAsync(s => id ? s.run(id) : Promise.resolve(undefined), [id])
  const trace = useAsync(s => id ? s.runTrace(id) : Promise.resolve(undefined), [id])
  return { detail, trace, reload: () => { detail.reload(); trace.reload() } }
}

function useLiveRun(run: RunDetail | undefined, reload: () => void) {
  const ds = useSource()
  const update = useRef(reload)
  update.current = reload
  const id = run?.run.runId
  const live = !!run && !run.interrupted && isWorking(run.run.status)
  useEffect(() => {
    if (!live || !id) return
    let timer: number | undefined
    const schedule = () => {
      if (timer !== undefined) return
      timer = window.setTimeout(() => { timer = undefined; update.current() }, 1600)
    }
    const off = ds.subscribe(id, schedule)
    // 运行可能在首次读取与建立订阅之间已结束。
    schedule()
    const offReturn = onTabReturn(schedule)
    return () => { off(); offReturn(); window.clearTimeout(timer) }
  }, [id, live, ds])
}

const status = { fail: '未达标', pass: '达标', unknown: '待核对', observe: '观察', pending: '进行中' }
const destination = (runId: string, id?: string) => '/run/' + encodeURIComponent(runId) + (id ? '?node=' + encodeURIComponent(id) : '')

function canInspect(n: NodeReading | undefined) {
  return !!n && (!!n.calls.length || !!n.node.attempts && (n.node.kind === 'agent' || !!n.node.role))
}

function NodeBreakdown({ nodes, current, runId, inspect }: {
  nodes: NodeReading[]; current?: string; runId: string; inspect: (focus: Focus) => void
}) {
  const [issuesOnly, filter] = useState(false)
  const problems = nodes.filter(n => n.issue || isBroken(n.node))
  const listed = issuesOnly ? problems : nodes
  return <section className="em-breakdown">
    <div className="lab-row">
      <h2>逐节点排查</h2>
      <span className="lab-meta">{nodes.length} 个节点</span>
      {!!problems.length && <button className="btn btn-sm" aria-pressed={issuesOnly} onClick={() => filter(!issuesOnly)}>
        {issuesOnly ? '显示全部' : '只看异常 (' + problems.length + ')'}</button>}
      <Link className="btn btn-ghost btn-sm lab-push" to={destination(runId) + '?view=trace'}>完整轨迹<ExternalLink /></Link>
    </div>
    <div className="em-table-wrap">
      <table className="em-nodes">
        <thead><tr><th>节点</th><th>执行状态</th><th>耗时</th><th>Token</th><th>异常线索</th><th>定位</th></tr></thead>
        <tbody>{listed.map(n => <tr key={n.node.id} className={current === n.node.id ? 'em-related' : undefined}>
          <th scope="row"><Link to={destination(runId, n.node.id)}>{n.node.title}</Link></th>
          <td><StatusBadge meta={NODE_STATUS[n.node.status]} /></td>
          <td className="num">{n.elapsed !== undefined ? fmtDuration(n.elapsed) : '—'}</td>
          <td className="num" title={n.tokens?.toLocaleString()}>{fmtTokens(n.tokens || undefined)}</td>
          <td>{n.issue ? <span className="lab-warn">{n.issue.slice(0, 105)}</span> : '—'}</td>
          <td>{canInspect(n) ? <button className="btn btn-sm" onClick={() => inspect(n.focus)}>回放节点</button>
            : <Link className="btn btn-sm" to={destination(runId, n.node.id)}>查看详情</Link>}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </section>
}

function Findings({ reading, node, runId, editGoals, inspect }: {
  reading: Reading; node?: NodeReading; runId: string; editGoals: () => void; inspect: (focus: Focus, edit?: boolean) => void
}) {
  const focus = reading.focus
  return <aside className="em-finding lab-stack" aria-live="polite">
    <div className="lab-row"><Crosshair size={15} /><h3>{reading.title} · {focus ? '定位线索' : '检查依据'}</h3></div>
    <p>{reading.reason}</p>
    {focus && <div className="em-proof">
      <Link to={destination(runId, focus.node.id)}><b>{focus.node.title}</b><ChevronRight size={14} /></Link>
      {focus.toolSeq !== undefined && <span className="lab-meta">工具事件 #{focus.toolSeq}</span>}
      {focus.evidence && <div className="em-excerpt">{focus.evidence}</div>}
    </div>}
    <p>{reading.advice}</p>
    <div className="lab-row">
      {focus && canInspect(node) ? <>
        <button className="btn btn-primary" onClick={() => inspect(focus)}>{reading.state === 'fail' ? '定位问题步骤' : '回放上下文'}<ArrowRight /></button>
        <button className="btn" onClick={() => inspect(focus, true)}>修改后试跑</button>
      </> : focus ? <Link className="btn" to={destination(runId, focus.node.id)}>查看节点详情<ArrowRight /></Link>
        : reading.id === 'output' ? <button className="btn btn-primary" onClick={editGoals}>设置回答预期</button>
        : <Link className="btn" to={destination(runId) + '?view=trace'}>核对执行轨迹</Link>}
    </div>
  </aside>
}

function MetricTable({ rows, baseline, active, select, comparing }: {
  rows: Reading[]; baseline?: Reading[]; active: Reading; select: (id: MetricId) => void; comparing: boolean
}) {
  return <div className="em-metrics">
    <div className="em-metric em-head" aria-hidden>
      <span>指标</span><span>目标</span><span>本次实测</span>
      {comparing && <><span>对照运行</span><span>变化</span></>}<span>判断</span>
    </div>
    {rows.map(row => {
      const other = baseline?.find(o => o.id === row.id)
      const diff = difference(other, row)
      return <button key={row.id} className="em-metric" aria-pressed={active.id === row.id} onClick={() => select(row.id)}>
        <b>{row.title}</b><span className="em-goal" title={row.goal}><small>目标 </small>{row.goal}</span>
        <strong className="num"><small>本次 </small>{row.actual}</strong>
        {comparing && <><span className="num"><small>对照 </small>{other?.actual ?? '—'}</span>
          <span className={'num em-' + diff?.trend}><small>变化 </small>{diff?.text ?? '—'}</span></>}
        <span className={'em-outcome em-' + row.state}>{status[row.state]}<ChevronRight size={13} /></span>
      </button>
    })}
  </div>
}

function readGoals(storage: string): Goals {
  try { return JSON.parse(localStorage.getItem(storage) ?? 'null') ?? {} } catch { return {} }
}

type Snapshot = { detail: RunDetail; trace?: RunExecutionTrace }
function Assessment({ data, previous, comparing, storage, open, started }: {
  data: Snapshot; previous?: Snapshot; comparing: boolean; storage?: string; open: OpenNode; started: (id: string) => void
}) {
  const [goals, setGoals] = useState<Goals>(() => storage ? readGoals(storage) : {})
  const [editing, edit] = useState(false)
  const [confirming, confirm] = useState(false)
  const { query } = useLocation()
  const selected = query.get('metric')
  const select = (metric?: MetricId) => setQuery({ runId: data.detail.run.runId, metric })
  const { detail, trace } = data
  const { run, quality } = detail
  const { rows, nodes, working } = inspectRun(detail, trace, goals)
  const baseline = previous && inspectRun(previous.detail, previous.trace, goals).rows
  const failures = rows.filter(r => r.state === 'fail')
  const active = rows.find(r => r.id === selected) ?? (detail.interrupted ? rows.find(r => r.id === 'nodes') : failures[0]) ?? rows[0]!
  const compare = comparing && !working && !detail.interrupted
  const disabled = rerunDisabled(run)
  const read = (focus: Focus, edit?: boolean) => open(run.runId, focus, goals.output?.nodeId === focus.node.id ? goals.output : undefined, edit)
  function save(next: Goals) {
    setGoals(next)
    select(next.output ? 'output' : undefined)
    try {
      if (!storage) throw new Error()
      localStorage.setItem(storage, JSON.stringify(next))
    } catch { toast('无法写入本机偏好，设置仅本页有效', { tone: 'failed' }) }
  }
  return <>
    <section className="em-assessment">
      <div className="lab-row em-title">
        <StatusBadge meta={runStatusMeta(run.status, detail.interrupted)} />
        <h2>{detail.interrupted ? '运行已中断，部分数据尚未产生' : failures.length ? failures.length + ' 项未达标，先看「' + failures[0]!.title + '」' : working ? '任务尚未结束' :
          !goals.output ? '待设置回答预期' : rows[0]!.state === 'unknown' ? '回答质量待核对' : '已核对的目标均达标'}</h2>
        <button className="btn btn-sm lab-push" onClick={() => edit(true)}><SlidersHorizontal />设置指标</button>
        <button className="btn btn-sm" disabled={!!disabled} title={disabled} onClick={() => confirm(true)}><RotateCw />重跑整个任务</button>
      </div>
      <div className="lab-row lab-meta em-summary">
        <span>{run.requirementId}</span><Link className="mono" to={destination(run.runId)}>{run.runId}</Link>
        {quality && <span>通过校验 {quality.verified} 次 · 过程拦截 {quality.intercepted} 项</span>}
        {disabled && <span>{disabled}</span>}
        {working && <span>执行中只显示当前进度，结束后比较</span>}
        {previous && (previous.detail.workflow.version !== detail.workflow.version || previous.detail.graph.nodes.length !== detail.graph.nodes.length) &&
          <span className="lab-warn">两次工作流版本或节点数不同，比较时请核对范围</span>}
      </div>
      <div className={'em-columns' + (compare ? ' em-compare' : '')}>
        <MetricTable rows={rows} baseline={baseline} comparing={compare} active={active} select={select} />
        <Findings reading={active} node={nodes.find(n => n.node.id === active.focus?.node.id)} runId={run.runId} editGoals={() => edit(true)} inspect={read} />
      </div>
    </section>
    <NodeBreakdown nodes={nodes} current={active.focus?.node.id} runId={run.runId} inspect={read} />
    {editing && <GoalForm nodes={nodes} goals={goals} close={() => edit(false)} save={save} />}
    {confirming && <RerunDialog detail={detail} close={() => confirm(false)} onStarted={started} />}
  </>
}

function option(run: RunSummary) {
  return { value: run.runId, label: fmtDate(run.startedAt) + ' · ' + labelRun(run),
    description: [runStatusMeta(run.status, run.interrupted).label, run.requirementId, run.runId].join(' · ') }
}

export function TaskOverview({ open }: { open: OpenNode }) {
  const { query, spaceId } = useLocation()
  const list = useAsync(ds => ds.runs(), [spaceId])
  const me = useAsync(ds => ds.me(), [spaceId])
  const space = useAsync(ds => ds.space(), [spaceId])
  const [search, setSearch] = useState('')
  const runs = [...(list.data ?? [])].sort(newestFirst)
  const currentId = query.get('runId') || (runs.find(r => r.kind !== 'task' && r.workflowId !== 'lead') ?? runs[0])?.runId
  const current = runs.find(r => r.runId === currentId)
  const selected = useRunData(currentId)
  const detail = selected.detail.data
  useLiveRun(detail, selected.reload)
  const available = current ? runs.filter(r => sameTask(current, r)) : []
  const baseline = query.get('baseline')
  const previousId = available.find(r => baseline ? r.runId === baseline : current && newestFirst(current, r) < 0)?.runId
  const previous = useRunData(previousId)
  const previousDetail = previous.detail.data
  const key = search.trim().toLowerCase()
  const choices = runs.filter(r => [r.requirementId, r.workflowId, r.runId, labelRun(r)].join(' ').toLowerCase().includes(key))
  const storage = detail && me.data && space.data ? 'meshonal.eval.goals.' + JSON.stringify([
    space.data.id, me.data.id, detail.run.requirementId, detail.run.workflowId,
    detail.run.kind === 'task' ? detail.run.origin?.title || detail.run.runId : null,
  ]) : undefined
  function select(id: string, compareTo?: string) {
    setSearch('')
    setQuery({ runId: id, baseline: compareTo, metric: undefined })
  }
  function refresh() {
    list.reload()
    selected.reload()
    previous.reload()
  }
  if (list.error && !currentId) return <ErrorState error={list.error} onRetry={refresh} />
  if (!currentId) return list.loading ? <SkeletonRows rows={5} /> :
    <EmptyState compact title="还没有任务记录" body="执行任务后，来这里查看指标。也可切换到会话或自定义输入试跑。" action={<button className="btn" onClick={refresh}>刷新</button>} />
  return <div className="lab-surface lab-stack em-overview">
    <div className="em-filters">
      <label className="lab-search"><Search size={14} /><input aria-label="搜索任务" placeholder="搜索任务、需求或运行 ID" value={search} onChange={e => setSearch(e.target.value)} /></label>
      <div className="em-filter"><span>本次</span>
        <SelectMenu fullWidth ariaLabel="选择本次任务" placeholder={list.loading ? '正在读取运行' : currentId} value={currentId}
          options={runs.map(option)} onChange={select} /></div>
      <div className="em-filter"><span>对照</span>
        <SelectMenu fullWidth ariaLabel="对照运行" value={previousId ?? 'none'} disabled={!available.length}
          options={[{ value: 'none', label: available.length ? '不对照' : '暂无同任务记录' }, ...available.map(option)]}
          onChange={id => select(currentId, id)} /></div>
      <button className="btn btn-ghost btn-icon" title="刷新任务指标" aria-label="刷新任务指标" onClick={refresh}><RefreshCw /></button>
    </div>
    {key && <div className="em-choices">
      {choices.length ? choices.map(r => <button className="lab-choice pressable" key={r.runId} onClick={() => select(r.runId)}>
        <span>{option(r).label}<small>{option(r).description}</small></span><ChevronRight size={15} />
      </button>) : <p className="lab-meta">没有匹配的任务，请更换关键词。</p>}
    </div>}
    {[list, selected.detail, selected.trace, previous.detail, previous.trace].map((q, index) =>
      q.error && <ErrorState compact key={index} error={q.error} onRetry={q.reload} />)}
    {baseline && baseline !== 'none' && !previousId && !list.loading && <p className="lab-warning">未找到匹配的对照运行，请重新选择同一任务的记录。</p>}
    {selected.trace.loading && !selected.trace.data && detail && <SkeletonRows rows={1} />}
    {detail ? <Assessment key={currentId + storage} storage={storage} started={id => { select(id, currentId); list.reload() }} open={open}
      data={{ detail, trace: selected.trace.data }} comparing={!!previousId}
      previous={previousDetail && { detail: previousDetail, trace: previous.trace.data }} /> :
      selected.detail.loading && <SkeletonRows rows={6} />}
  </div>
}
