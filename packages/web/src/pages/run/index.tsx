import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Background, BackgroundVariant, Controls, MiniMap, Panel, ReactFlow, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Crosshair, Fingerprint, GanttChartSquare, History, ListTree, Map as MapIcon, Maximize2, MessagesSquare, OctagonX, Play, RotateCw, Settings2, Square, Unplug, Workflow } from 'lucide-react'
import type { RunDetail, RunSummary } from '@meshonal/core'
import { requirementGroup } from '@meshonal/core/outcome'
import { supersededBy } from './run-context'
import { useAsync, useSource } from '../../api'
import { DeliveryButton } from '../../components/delivery-button'
import { useCrumbs } from '../../components/layout'
import { StageRail } from '../../components/stage-rail'
import { CountUp, Dialog, ErrorState, Segmented, Skeleton, StatusBadge, SuggestionChips, toast, useStewardSuggestions } from '../../components/ui'
import { fmtCost, fmtDate, fmtDuration, fmtTokens, totalTokens } from '../../lib/format'
import { useLastDefined, usePresence } from '../../lib/motion'
import { Link, setQuery, useLocation } from '../../lib/router'
import { nodeStatusMeta, RUN_STATUS, runStatusMeta } from '../../lib/status'
import { useIsDark } from '../../lib/theme'
import { layoutRun, type DagNodeData, type FlowNode } from './dag-layout'
import { decorate, useCompletionPulses, useReplay } from './canvas-motion'
import { nodeTypes } from './dag-nodes'
import { edgeTypes } from './dag-edges'
import { EventTicker } from '../../components/event-ticker'
import { NodeDrawer } from './node-drawer'
import { recoveryPlan, selectedRetries } from './recovery'
import { RunCounters } from './run-counters'
import { RunSessionsView } from './sessions-view'
import { TimeView } from './time/time-view'
import { RunTraceView } from './trace-view'
import './run.css'
import './run-motion.css'
import { onTabReturn } from '../../lib/visible'

/** 整数读数：过渡中途也按整数显示（CountUp 默认格式会在中途露出小数）。 */

/** 图例和右上角工具条大约占 52px，fitView 时顶部至少留这么多，泳道列头才不会被盖住。 */
const PANEL_CLEARANCE = 60

/** 小地图默认收起（会挡住左下角的画布内容），开关按浏览器记住。 */
function useMiniMapPref(): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem('meshonal.minimap') === '1'
    } catch {
      return false
    }
  })
  const set = (v: boolean) => {
    setOn(v)
    try {
      localStorage.setItem('meshonal.minimap', v ? '1' : '0')
    } catch {
      // 存不下就只在本页生效
    }
  }
  return [on, set]
}

type RunView = 'canvas' | 'sessions' | 'trace'
/** 轨迹的两种读法：逐步看每个节点做了什么，或者放到时间轴上看谁和谁并行、在哪等了多久。 */
type TraceBy = 'steps' | 'time'

/** 画布 / 会话 / 轨迹切换：三个视图在同一位置放同一个开关，写进 URL 的 view。 */
function ViewSwitch({ value }: { value: RunView }) {
  return (
    <Segmented<RunView>
      size="sm"
      ariaLabel="运行视图"
      value={value}
      onChange={(v) => setQuery({ view: v === 'canvas' ? undefined : v, by: undefined })}
      options={[
        { value: 'canvas', label: '画布', icon: Workflow },
        { value: 'sessions', label: '会话', icon: MessagesSquare },
        { value: 'trace', label: '轨迹', icon: ListTree },
      ]}
    />
  )
}

function TraceToolbar({ by }: { by: TraceBy }) {
  return (
    <>
      <ViewSwitch value="trace" />
      <Segmented<TraceBy>
        size="sm"
        ariaLabel="轨迹读法"
        value={by}
        onChange={(next) => setQuery({ view: 'trace', by: next === 'time' ? next : undefined })}
        options={[
          { value: 'steps', label: '按步骤', icon: ListTree },
          { value: 'time', label: '按时间', icon: GanttChartSquare },
        ]}
      />
    </>
  )
}

/** 抽屉收起过渡时长，与 run-motion.css 的 .drawer[data-state='exit'] 一致。 */
const DRAWER_EXIT_MS = 160

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active])
  return now
}

export function RunPage({ runId }: { runId: string }) {
  const ds = useSource()
  const { query } = useLocation()
  const selected = query.get('node') ?? undefined
  const stageFocus = query.get('stage') ?? undefined
  const viewParam = query.get('view')
  // 旧链接 ?view=time 是现在的"轨迹 · 按时间"
  const view: RunView = viewParam === 'trace' || viewParam === 'time' ? 'trace' : viewParam === 'sessions' ? 'sessions' : 'canvas'
  const traceBy: TraceBy = viewParam === 'time' || query.get('by') === 'time' ? 'time' : 'steps'
  const fullBleed = view === 'sessions'
  const suggestions = useStewardSuggestions('run', runId)
  const q = useAsync((s) => s.run(runId), [runId])
  const audit = useAsync((s) => s.audit(runId), [runId])
  const [liveTick, setLiveTick] = useState(0)
  // 头部用量取 server 的 RunSummary.usage（与运行列表、需求页同一口径），web 不自己累加。
  // 同时取需求的运行历史，识别旧运行是否被后来的流水线取代。
  const reqId = q.data?.run.requirementId
  const runs = useAsync((s) => (reqId ? s.requirementRuns(reqId) : Promise.resolve(undefined)), [runId, reqId])
  const summary = runs.data?.runs.find((r) => r.runId === runId)
  const reload = useRef({ run: q.reload, usage: runs.reload })
  reload.current = { run: q.reload, usage: runs.reload }

  // SSE：每来一条事件，节流刷新运行图；抽屉按 liveTick 刷新。已结束的运行不再订阅，免得空占一条长连接。
  // 用量或节点状态变化后重拉需求摘要，节点进度和 Token 都沿用服务端口径。
  const live = q.data ? q.data.run.status === 'running' || q.data.run.status === 'waiting_human' : false
  useEffect(() => {
    if (!live) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let usageDirty = false
    const off = ds.subscribe(runId, (e) => {
      if (['harness.usage', 'node.finished', 'node.failed', 'node.started', 'dag.expanded', 'run.finished', 'run.started'].includes(e.type)) usageDirty = true
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        reload.current.run()
        if (usageDirty) reload.current.usage()
        usageDirty = false
        setLiveTick((t) => t + 1)
      }, 400)
    })
    // 后台标签页断开过流：回来时重拉一次（从没收到过事件时没有游标可补）
    const offReturn = onTabReturn(() => {
      reload.current.run()
      setLiveTick((t) => t + 1)
    })
    return () => {
      off()
      offReturn()
      if (timer) clearTimeout(timer)
    }
  }, [ds, runId, live])
  // 运行刚结束：订阅已关，补拉一次，接住收尾时晚于事件落盘的状态
  const wasLive = useRef(live)
  useEffect(() => {
    if (wasLive.current && !live) {
      const timer = setTimeout(() => { reload.current.run(); setLiveTick((t) => t + 1) }, 800)
      wasLive.current = live
      return () => clearTimeout(timer)
    }
    wasLive.current = live
  }, [live])

  const d = q.data
  useCrumbs(
    [
      { label: '需求', to: '/requirements' },
      { label: d ? <span className="mono">{d.run.requirementId}</span> : <Skeleton w={56} h={10} />, to: d ? `/req/${d.run.requirementId}?tab=runs` : undefined },
      { label: <span className="mono">{runId}</span> },
    ],
    [runId, d?.run.requirementId],
  )
  const running = d?.run.status === 'running' && !d.interrupted
  const now = useNow(running)
  const stages = d?.stages ?? []
  const drawerPresence = usePresence(Boolean(selected), DRAWER_EXIT_MS)
  const drawerNodeId = useLastDefined(selected)

  if (q.error && !d) return <ErrorState error={q.error} onRetry={q.reload} />

  const counts = d
    ? {
        progress: summary?.progress ?? {
          done: d.graph.nodes.filter((n) => n.status === 'succeeded' || n.status === 'skipped').length,
          total: d.graph.nodes.length,
          failed: d.graph.nodes.filter((n) => n.status === 'failed' || n.status === 'blocked').length,
        },
        usage: summary?.usage ?? d.usage,
      }
    : undefined
  const newer = d && runs.data ? supersededBy(runs.data.runs, d.run) : undefined

  return (
    <div className="run-page" data-view={view}>
      <header className="run-header">
        <div className="run-title-row">
          <h1 className="run-title">{d ? d.workflow.title : <Skeleton w={160} h={18} />}</h1>
          {d && <span className="mono run-wf">{d.workflow.id}@{d.workflow.version}</span>}
          {d && <StatusBadge meta={runStatusMeta(d.run.status, d.interrupted)} />}
          {d && <RunCounters detail={d} />}
          <span style={{ flex: 1 }} />
          {d && counts && (
            <div className="run-facts">
              <span>
                <label>开始</label>
                <span className="mono">{fmtDate(d.run.startedAt)}</span>
              </span>
              <span>
                <label>耗时</label>
                <span className="mono num">{fmtDuration((d.run.endedAt ? Date.parse(d.run.endedAt) : now) - Date.parse(d.run.startedAt))}</span>
              </span>
              <span title={`流程图共 ${d.graph.nodes.length} 个节点（含尚未实例化节点）；进度与需求运行列表一致`}>
                <label>节点</label>
                <span className="mono num">
                  {counts.progress ? <><CountUp value={counts.progress.done} />/{counts.progress.total}</> : '—'}
                  {!!counts.progress?.failed && <b style={{ color: 'var(--st-failed)' }}> · {counts.progress.failed} 失败</b>}
                </span>
              </span>
              <span>
                <label>Token</label>
                <span className="mono num">{counts.usage ? fmtTokens(totalTokens(counts.usage)) : '—'}</span>
              </span>
              <span>
                <label>成本</label>
                <span className="mono num">{fmtCost(counts.usage?.costUsd)}</span>
              </span>
              {audit.data && (
                <span className={`audit-pill${audit.data.ok ? '' : ' broken'}`} title="事件日志的哈希链校验：完整表示运行记录没有被改动过">
                  <Fingerprint />
                  {audit.data.ok ? '哈希链完整' : `断链 #${audit.data.brokenAt}`}
                </span>
              )}
            </div>
          )}
          {d && <Link className="btn btn-sm" to={'/eval?tab=lab&runId=' + encodeURIComponent(runId)}><Crosshair />任务评测</Link>}
          {d && <DeliveryButton runId={runId} />}
        </div>
        {/* 等运行列表到了再画：先画红色"重试"再换成"已被取代"，正好是误点的时候 */}
        {d && (d.interrupted || d.run.status === 'failed') && (runs.data || runs.error) && <RecoveryBar detail={d} newer={newer} delivered={runs.data ? requirementGroup(runs.data) === 'delivered' : false} historyUnknown={!!runs.error} onDone={q.reload} />}
        {!fullBleed && (
          <div className="run-stage-row">
            {d ? <StageRail size="sm" stages={stages} empty="这个流程没有划分阶段" onStage={(id) => setQuery({ stage: id === stageFocus ? undefined : id })} activeId={stageFocus} /> : <Skeleton h={26} />}
          </div>
        )}
        {!fullBleed && d && suggestions.length > 0 && <SuggestionChips className="run-suggest" items={suggestions} context={[{ type: 'run', id: runId, label: runId }]} />}
      </header>
      <div className="run-body">
        {!d ? (
          <div className="run-loading-shell" aria-label="加载运行视图">
            <Skeleton w="260px" h={28} />
            <div className="run-loading-grid">
              <Skeleton w="100%" h={180} />
              <Skeleton w="100%" h={180} />
              <Skeleton w="100%" h={180} />
            </div>
          </div>
        ) : view === 'sessions' ? (
          <div key="sessions" className="run-view">
            <RunSessionsView runId={runId} detail={d} liveTick={liveTick} selected={selected} toolbar={<ViewSwitch value="sessions" />} />
          </div>
        ) : view === 'trace' && traceBy === 'time' ? (
          <div key="time" className="run-view">
            <TimeView runId={runId} detail={d} liveTick={liveTick} selected={selected} toolbar={<TraceToolbar by="time" />} />
          </div>
        ) : view === 'trace' ? (
          <div key="trace" className="run-view">
            <RunTraceView runId={runId} liveTick={liveTick} selected={selected} toolbar={<TraceToolbar by="steps" />} />
          </div>
        ) : (
          <div key="canvas" className="run-view">
            <RunCanvas detail={d} selected={selected} stageFocus={stageFocus} />
          </div>
        )}
        {d && !fullBleed && (view !== 'trace' || traceBy === 'time' || Boolean(query.get('dtab'))) && drawerPresence.mounted && drawerNodeId && d.run.nodes[drawerNodeId] && (
          <NodeDrawer presence={drawerPresence.state} runId={runId} requirementId={d.run.requirementId} nodeId={drawerNodeId} graphNode={d.graph.nodes.find((n) => n.id === drawerNodeId)} expansions={d.run.expansions} liveTick={liveTick} />
        )}
      </div>
      {d && !fullBleed && <EventTicker runId={runId} live={live} liveTick={liveTick} onLocate={(node) => setQuery({ node, dtab: undefined })} />}
    </div>
  )
}

/**
 * 运行停住了时的恢复条：
 * - 中断（状态还是 running，但没有进程在执行，serve 重启或崩溃留下的）→ 继续运行（run.resume）
 * - 失败 → 列出失败 / 阻塞的节点和原因，重试这些节点（run.retry），不必整个运行从头来
 * - 之后已经有更新的运行（newer）→ 改成信息条，指向新运行；继续 / 重试降为次要按钮，并先确认（会再消耗 token、可能改动后来的产物）
 */
function RecoveryBar({ detail, newer, delivered, historyUnknown, onDone }: { detail: RunDetail; newer?: RunSummary; delivered?: boolean; historyUnknown?: boolean; onDone: () => void }) {
  const ds = useSource()
  const [busy, setBusy] = useState(false)
  const [reviewing, setReviewing] = useState<{ version: string; selected: string[] }>()
  const runId = detail.run.runId
  const nodes = Object.values(detail.run.nodes)
  const mode = detail.interrupted ? 'interrupted' : 'failed'
  const plan = recoveryPlan(nodes, mode === 'interrupted')
  const targets = plan.targets.map(n => n.id)
  const firstError = plan.targets.find(n => n.error)?.error
  const version = JSON.stringify([runId, mode, newer?.runId, delivered, historyUnknown, plan.targets])
  const openReview = () => setReviewing({ version, selected: targets })
  const selected = selectedRetries(plan.targets, reviewing?.selected ?? [])
  const outdated = reviewing && reviewing.version !== version
  const act = async () => {
    if (busy || outdated || !reviewing || (mode === 'failed' && !selected.length)) return
    setBusy(true)
    try {
      const r =
        mode === 'interrupted'
          ? await ds.runCommand('run.resume', { input: { runId }, reason: `继续被中断的运行 ${runId}` })
          : await ds.runCommand('run.retry', { input: { runId, nodeIds: selected }, reason: `重试失败的节点：${selected.join('、')}` })
      if (!r.ok) throw new Error(r.message)
      setReviewing(undefined)
      toast(mode === 'interrupted' ? '已继续运行' : '已开始重试', { body: selected.length ? `重试 ${selected.join('、')}。` : undefined })
      onDone()
    } catch (e) {
      toast(mode === 'interrupted' ? '没继续成' : '没重试成', { tone: 'failed', body: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const Icon = mode === 'interrupted' ? Unplug : OctagonX
  const actLabel = busy ? (mode === 'interrupted' ? '继续中…' : '重试中…') : mode === 'interrupted' ? '继续运行' : '重试失败的节点'
  const history = newer ? `已有更新的运行 ${newer.runId}（${RUN_STATUS[newer.status].label}）。`
    : delivered ? '需求已经交付。' : historyUnknown ? '暂时无法确认这次运行是否已被取代。' : ''
  const review = reviewing && <Dialog open onClose={() => !busy && setReviewing(undefined)} dismissible={!busy}
    title={mode === 'interrupted' ? '核对中断前的进度' : '选择要重试的节点'}
    description={history + '恢复后可能再次调用 Agent、消耗额度或改写产物。请先核对已执行的外部操作。'}
    footer={<>
      <button type="button" className="btn" onClick={() => setReviewing(undefined)} disabled={busy} data-autofocus>取消</button>
      {outdated ? <button type="button" className="btn btn-primary" onClick={openReview}>刷新重试范围</button>
        : <button type="button" className="btn btn-primary" disabled={busy || (mode === 'failed' && !selected.length)} onClick={() => void act()}>
          {mode === 'failed' && !busy ? `重试选中的 ${selected.length} 个节点` : actLabel}
        </button>}
    </>}>
    <div className="run-recover-list">
      {outdated && <p role="alert">运行状态有变化，请刷新后重新核对。</p>}
      <p className="run-recover-confirm">已成功 {plan.succeeded} 个节点。
        {mode === 'interrupted' ? '将从保存的进度恢复调度，中断时正在执行的节点可能重新执行。'
          : '未选中的失败节点仍会阻止相应分支完成。重试后，受影响的下游节点可能重新调度。'}
      </p>
      {plan.targets.map(n => (
        <div key={n.id} className="run-recover-choice">
          <label>
            {mode === 'failed' && <input type="checkbox" checked={selected.includes(n.id)} disabled={busy || !!outdated}
              onChange={e => setReviewing({ version, selected: e.target.checked ? [...selected, n.id] : selected.filter(id => id !== n.id) })} />}
            {' '}<span className="mono">{n.id}</span> · {n.status === 'blocked' ? '阻塞' : n.status === 'running' ? '中断' : '失败'}
            {n.error && <small>{n.error}</small>}
          </label>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => {
            setReviewing(undefined)
            setQuery({ node: n.id, dtab: undefined })
          }}>查看节点</button>
        </div>
      ))}
    </div>
  </Dialog>
  if (newer || delivered || historyUnknown)
    return (
      <div className="run-recover" data-mode="superseded" role="status">
        <History aria-hidden />
        <span
          className="run-recover-text"
          title={`${newer ? `这次运行已被取代：之后的运行 ${newer.runId}` : ''}${firstError ? ` · ${targets.join('、')}：${firstError}` : ''}`}
        >
          {newer ? <><b>这次运行已被取代</b>：之后的运行 <Link to={`/run/${newer.runId}`} className="mono">{newer.runId}</Link>
            {newer.status === 'succeeded' ? ' 已完成' : `（${runStatusMeta(newer.status, newer.interrupted).label}）`}，需求的进展以它为准。</>
            : <b>{delivered ? '需求已交付，请先查看需求进展再重跑旧运行。' : '无法读取需求的运行历史，重试前请确认是否已有更新的运行。'}</b>}
          {delivered && newer && ' 需求已交付。'}
          <span className="run-recover-error">
            {' '}
            这次{mode === 'interrupted' ? '停在' : '失败在'} <span className="mono">{targets.join('、') || '—'}</span>
            {firstError ? ` · ${firstError}` : ''}
          </span>
        </span>
        <Link to={newer ? `/run/${newer.runId}` : `/req/${detail.run.requirementId}`} className="btn btn-sm btn-primary">
          {newer ? '去最新运行' : '去需求页'}
        </Link>
        {(mode === 'interrupted' || targets.length > 0) && (
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={openReview}>
            {mode === 'interrupted' ? <Play aria-hidden /> : <RotateCw aria-hidden />}
            {mode === 'interrupted' ? '仍要继续…' : '仍要重试…'}
          </button>
        )}
        {review}
      </div>
    )
  return (
    <div className="run-recover" data-mode={mode} role="status">
      <Icon aria-hidden />
      <span className="run-recover-text">
        {mode === 'interrupted' ? (
          <>
            <b>运行中断了</b>：没有进程在执行它，通常是 serve 重启或崩溃时停下的。
            {targets.length > 0 && (
              <>
                停在 <span className="mono">{targets.join('、')}</span>，继续会从这里重跑。
              </>
            )}
          </>
        ) : (
          <>
            <b>运行失败</b>
            {targets.length > 0 && (
              <>
                ：<span className="mono">{targets.join('、')}</span>
                {firstError ? <span className="run-recover-error" title={firstError}> · {firstError}</span> : null}
              </>
            )}
            。可先查看每个节点的原因，再选择重试范围。
          </>
        )}
      </span>
      {(mode === 'interrupted' || targets.length > 0) && (
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={openReview}>
          {mode === 'interrupted' ? <Play aria-hidden /> : <RotateCw aria-hidden />}
          {actLabel}
        </button>
      )}
      {review}
      {mode === 'failed' && plan.envFailure && (
        <Link to="/settings?tab=runtime" className="btn btn-sm" title="认证、登录或 harness 环境问题，重试前先检查配置">
          <Settings2 aria-hidden />
          检查模型与 Harness 设置
        </Link>
      )}
    </div>
  )
}

function RunCanvas({ detail, selected, stageFocus }: { detail: RunDetail; selected?: string; stageFocus?: string }) {
  const dark = useIsDark()
  const stages = useMemo(() => detail.stages ?? [], [detail])
  const layout = useMemo(() => layoutRun(detail.graph, detail.workflow.stages, stages, detail.run.expansions, selected), [detail, stages, selected])
  const [miniMap, setMiniMap] = useMiniMapPref()
  const rf = useRef<ReactFlowInstance<FlowNode> | null>(null)
  const drawerOpen = Boolean(selected)
  // 动效状态（docs/design/27 §2.1）：悬停的上下游、刚完成节点的交接信号、回放
  const [hover, setHover] = useState<string>()
  const pulses = useCompletionPulses(detail.graph.nodes)
  const replay = useReplay(detail)
  const focus = hover ?? selected
  const view = useMemo(() => decorate(layout, focus, pulses, replay, Boolean(selected && !hover)), [layout, focus, pulses, replay, selected, hover])

  function focusStage(instance: ReactFlowInstance<FlowNode>, animate: boolean, pick?: string) {
    const active = stages.find((s) => s.status === 'running' || s.status === 'waiting_human' || s.status === 'failed')
    const loop = detail.graph.nodes.find((n) => n.kind === 'loop')
    const stageId = pick ?? (selected && layout.stageOf.get(selected)) ?? active?.id ?? (loop && layout.stageOf.get(loop.id)) ?? stages[stages.length - 1]?.id
    const ids = stageId ? (layout.stageNodes.get(stageId) ?? []) : []
    void instance.fitView({
      nodes: [...ids, `__lane__/${stageId}`].map((id) => ({ id })),
      padding: { top: `${PANEL_CLEARANCE}px`, bottom: '56px', left: '48px', right: drawerOpen ? '620px' : '48px' },
      maxZoom: 1,
      minZoom: 0.45,
      duration: animate ? 400 : 0,
    })
  }

  // 阶段条点了某个阶段：画布平移缩放到该泳道（400ms，与 fitView 其他入口同速）
  const focusRef = useRef(focusStage)
  focusRef.current = focusStage
  useEffect(() => {
    if (stageFocus && rf.current) focusRef.current(rf.current, true, stageFocus)
  }, [stageFocus])
  // 回放时画布跟着在跑的阶段走，结束后回到原来的聚焦
  const replayed = replay.playing ? detail.graph.nodes.find((n) => n.kind !== 'loop' && replay.phaseOf(n.id) === 'run') : undefined
  const replayStage = replayed && layout.stageOf.get(replayed.id)
  useEffect(() => {
    if (replayStage && rf.current) focusRef.current(rf.current, true, replayStage)
  }, [replayStage])

  return (
    <div className={`run-canvas${hover ? ' has-focus' : selected ? ' has-sel' : ''}${replay.playing ? ' is-replay' : ''}`}>
      <ReactFlow<FlowNode>
        nodes={view.nodes}
        edges={view.edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        colorMode={dark ? 'dark' : 'light'}
        onInit={(i) => {
          rf.current = i
          // 多阶段长流水线（>5 阶段或 >10 节点）直接全局 fitView 会把节点缩成不可读像素块，默认聚焦活跃/失败阶段，右上角「全部」可一键看全局
          if (!stageFocus && !selected && stages.length <= 5 && detail.graph.nodes.length <= 10) {
            void i.fitView({
              padding: { top: `${PANEL_CLEARANCE}px`, bottom: '24px', left: '24px', right: drawerOpen ? '600px' : '24px' },
              minZoom: 0.62,
              maxZoom: 1,
              duration: 0,
            })
          } else {
            focusStage(i, false, stageFocus)
          }
        }}
        onNodeClick={(_, n) => {
          if (n.type === 'lane') return
          const id = n.id.startsWith('__expand__/') ? n.id.slice('__expand__/'.length) : n.id
          setQuery({ node: id === selected ? undefined : id, dtab: undefined })
        }}
        onPaneClick={() => selected && setQuery({ node: undefined, dtab: undefined })}
        onNodeMouseEnter={(_, n) => n.type === 'dag' && setHover(n.id)}
        onNodeMouseLeave={() => setHover(undefined)}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        minZoom={0.2}
        maxZoom={1.6}
        // 层级完全按 dag-layout 给的 zIndex：默认模式会把连着循环组子节点的边抬到子节点之上，边从卡片上穿过去
        zIndexMode="manual"
        proOptions={{ hideAttribution: true }}
        panOnScroll
        zoomOnDoubleClick={false}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--grid-dot)" />
        {miniMap && (
        <MiniMap
          pannable
          zoomable
          position="bottom-left"
          style={{ marginLeft: 56, width: 168, height: 104 }}
          nodeClassName={(n) => {
            if (n.type !== 'dag') return `mm-${n.type}`
            const { node } = n.data as DagNodeData
            return `mm-${nodeStatusMeta(node.status, node.waiting).tone}`
          }}
          nodeBorderRadius={4}
          maskColor="var(--mm-mask)"
        />
        )}
        <Controls showInteractive={false} position="bottom-left" />
        <Panel position="top-left" className="dag-legend">
          <span>
            <i className="lg-dep" />
            依赖
          </span>
          <span>
            <i className="lg-route" />
            判决路由
          </span>
          <span>
            <i className="lg-expand" />
            动态展开
          </span>
          <span>
            <i className="lg-rework" />
            打回
          </span>
        </Panel>
        <Panel position="top-right" className="dag-tools" style={{ marginRight: drawerOpen ? 'calc(var(--drawer-w, 560px) + 16px)' : undefined }}>
          <ViewSwitch value="canvas" />
          {replay.available && (
            <button
              className={`btn btn-sm${replay.playing ? ' on' : ''}`}
              onClick={() => (replay.playing ? replay.stop() : replay.start())}
              title={replay.playing ? '停止回放' : '把这次运行按真实先后压到 6 秒重演一遍'}
              aria-pressed={replay.playing}
              style={{ '--p': replay.progress } as CSSProperties}
            >
              {replay.playing ? <Square /> : <Play />}
              {replay.playing ? '停止' : '回放'}
            </button>
          )}
          <button className={`btn btn-sm${miniMap ? ' on' : ''}`} onClick={() => setMiniMap(!miniMap)} title={miniMap ? '隐藏小地图' : '显示小地图'} aria-pressed={miniMap}>
            <MapIcon />
            小地图
          </button>
          <button className="btn btn-sm" onClick={() => rf.current && focusStage(rf.current, true)} title="聚焦当前阶段">
            <Crosshair />
            聚焦
          </button>
          <button className="btn btn-sm" onClick={() => void rf.current?.fitView({ padding: { top: `${PANEL_CLEARANCE}px`, bottom: '56px', left: '24px', right: drawerOpen ? '600px' : '24px' }, duration: 400 })} title="适应视图">
            <Maximize2 />
            全部
          </button>
        </Panel>
      </ReactFlow>
      <RunFootnote detail={detail} />
    </div>
  )
}

function RunFootnote({ detail }: { detail: RunDetail }) {
  const exp = detail.run.expansions[0]
  return (
    <div className="run-footnote">
      <span title="画布展示这次运行用的流程快照；要改流程去流水线编辑器">流程快照</span>
      {exp && (
        <span>
          · <span className="mono">{exp.plannerId}</span> 展开 {exp.items.length} 项
        </span>
      )}
      <Link to={`/req/${detail.run.requirementId}?tab=activity`} className="run-footnote-link">
        审计日志 →
      </Link>
    </div>
  )
}
