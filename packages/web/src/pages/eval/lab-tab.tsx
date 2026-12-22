import { useState } from 'react'
import type { LabOrigin, LabPlan, LabReport, LabTrial, LabWorkflow, ReplayStep } from '@meshonal/core'
import { ArrowLeft, Braces, MessagesSquare, ChartNoAxesColumn, GitBranch, History, Play, ScanSearch, Workflow } from 'lucide-react'
import { useAsync, useSource } from '../../api'
import { Dialog, EmptyState, ErrorState, Segmented, SelectMenu, SkeletonRows, toast } from '../../components/ui'
import { fmtDate } from '../../lib/format'
import { setQuery, useLocation } from '../../lib/router'
import { LabFlow } from './lab-flow'
import { LabFork, changed, planProblem, trialCount } from './lab-fork'
import { startingFlow } from './lab-graph'
import { LabPicker } from './lab-picker'
import { LabTrace } from './lab-trace'
import { LabResults } from './lab-report'
import { agentLabel, agentOf, firstSignal, locateStep, labLink, levelName, readOrigin, reportStatus } from './lab-model'
import { QuickExpectation } from './metric-goals'
import { TaskOverview, type OpenNode } from './task-overview'
import { applyQuickRule, quickRule } from './task-metrics'
import './lab.css'

type View = 'pick' | 'trace' | 'fork' | 'flow' | 'result'
const labParams = { runId: undefined, nodeId: undefined, threadId: undefined, messageId: undefined, scope: undefined,
  invocation: undefined, toolSeq: undefined, answer: undefined, fromReport: undefined, variant: undefined, repeat: undefined, step: undefined, report: undefined }

export default function LabTab() {
  const { query, spaceId } = useLocation()
  const ds = useSource()
  const [origin, setOrigin] = useState(() => readOrigin(query))
  const [view, setView] = useState<View>(() => query.has('report') ? 'result' : origin ? 'trace' : 'pick')
  const [kind, setKind] = useState<'node' | 'message' | 'prompt'>(origin?.kind === 'message' ? 'message' : 'node')
  const [scope, setScope] = useState(origin?.kind === 'message' ? origin.scope : undefined)
  const [stepId, selectStep] = useState(query.get('step') ?? undefined)
  const [drafts, setDrafts] = useState<Record<string, Partial<LabPlan>>>({})
  const [flow, setFlow] = useState<LabWorkflow>(startingFlow)
  const [reportId, setReportId] = useState(query.get('report') || query.get('fromReport') || '')
  const [confirm, showConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [launchError, setLaunchError] = useState('')
  const sourceQuery = useAsync(s => origin ? s.labSource(origin) : Promise.resolve(undefined), [origin, spaceId])
  const options = useAsync(s => s.labOptions(), [spaceId])
  const history = useAsync(s => s.labReports(), [spaceId])
  const space = useAsync(s => s.space(), [spaceId])
  const source = sourceQuery.data
  const steps = source?.context.steps ?? []
  const invocation = query.get('invocation')
  const toolSeq = query.get('toolSeq')
  const requested = locateStep(steps, stepId, invocation, toolSeq, query.get('answer') === '1')
  const step = requested ?? firstSignal(steps) ?? (origin?.kind === 'message' ? steps.at(-1) : steps[0])
  const key = step && source ? source.fingerprint + '/' + step.id : ''
  const first = step && options.data ? agentOf(step, options.data) : undefined
  const draft = drafts[key]
  const plan: LabPlan | undefined = step && source ? {
    mode: 'continue', agents: first ? [first] : [], repeats: 1, edits: [], ...draft,
    stepId: step.id, fingerprint: source.fingerprint, origin: source.origin, workflow: flow,
  } : undefined
  const missed = !!source && !requested && !!(invocation || stepId || toolSeq)
  const canFork = !!step?.messages.length && !step.incomplete && !missed
  const patch = (data: Partial<LabPlan>) => setDrafts(all => ({ ...all, [key]: { ...all[key], ...data } }))
  const choose = (s: ReplayStep) => { selectStep(s.id); setQuery({ step: s.id, report: undefined, invocation: undefined, toolSeq: undefined, answer: undefined }) }
  const pick = (next: LabOrigin, restore?: LabPlan, at?: string) => {
    const identity = next.kind === 'prompt' ? {} : Object.fromEntries(new URL(labLink(next), location.origin).searchParams)
    setQuery({ ...labParams, ...identity, step: at ?? restore?.stepId })
    setOrigin(next)
    if (next.kind !== 'trial') setKind(next.kind)
    if (next.kind === 'message') setScope(next.scope)
    if (!restore) setReportId(next.kind === 'trial' ? next.reportId : '')
    selectStep(at ?? restore?.stepId)
    setView(restore && !at ? 'fork' : 'trace')
    if (restore) {
      setFlow(restore.workflow)
      setDrafts(all => ({ ...all, [restore.fingerprint + '/' + restore.stepId]: restore }))
    }
  }
  const back = () => {
    setQuery({ ...labParams, runId: origin?.kind === 'node' ? origin.runId : query.get('runId') ?? undefined })
    setView('pick')
    setOrigin(undefined)
    selectStep(undefined)
  }
  const open: OpenNode = (runId, focus, rule, edit) => {
    pick({ kind: 'node', runId, nodeId: focus.node.id })
    setQuery({ invocation: focus.invocation, toolSeq: focus.toolSeq?.toString(), answer: focus.answer ? '1' : undefined })
    setFlow(f => rule || quickRule(f) ? applyQuickRule(f, rule) : f)
    if (edit) setView('fork')
  }
  const showReport = (id: string, fromHistory = false) => {
    if (fromHistory && id !== reportId) {
      setOrigin(undefined)
      selectStep(undefined)
    }
    setReportId(id)
    setQuery({ ...(fromHistory && id !== reportId ? labParams : {}), report: id })
    setView('result')
  }
  const restore = async (r: LabReport, at?: string, trial?: LabTrial) => {
    if (trial) {
      setFlow(r.plan.workflow)
      pick({ kind: 'trial', reportId: r.id, variant: trial.variant, repeat: trial.repeat }, undefined, at)
      return
    }
    try {
      const loaded = await ds.labSource(r.plan.origin)
      if (loaded.fingerprint !== r.plan.fingerprint) throw new Error('原始记录已有变化，请重新选择步骤。历史分支没有套用到新输入。')
      pick(r.plan.origin, r.plan, at)
    } catch (error) { toast('无法载入分支', { tone: 'failed', body: (error as Error).message }) }
  }
  const start = async () => {
    if (!plan || busy) return
    setBusy(true)
    try {
      const report = await ds.startLab(plan)
      showConfirm(false)
      history.reload()
      showReport(report.id)
    } catch (e) { setLaunchError((e as Error).message) }
    finally { setBusy(false) }
  }
  const issue = plan && planProblem(plan, options.data)
  const expectation = <QuickExpectation flow={flow} update={setFlow} step={step} advanced={() => setView('flow')} />
  const info = origin?.kind === 'message' ? origin.scope === 'personal' ? '个人管家' : '空间总管'
    : origin?.kind === 'node' ? '任务节点' : origin?.kind === 'trial' ? '实验分支' : '自定义'
  return <div className="lab lab-stack">
    <div className="lab-row lab-nav">
      {view === 'pick' ? <Segmented value={kind} onChange={setKind} ariaLabel="评测对象" options={[
        { value: 'node', label: '任务', icon: Workflow }, { value: 'message', label: '会话', icon: MessagesSquare },
        { value: 'prompt', label: '自定义', icon: Braces },
      ]} /> : <button className="btn btn-ghost" onClick={back}><ArrowLeft />{kind === 'node' ? '返回任务指标' : '选择来源'}</button>}
      {view !== 'pick' && <Segmented<View> value={view} ariaLabel="实验操作" onChange={next => { setView(next); setQuery({ report: next === 'result' ? reportId : undefined }) }} options={[
        { value: 'trace', label: '逐步回放', icon: ScanSearch, disabled: !origin },
        { value: 'fork', label: '分支对比', icon: GitBranch, disabled: !canFork },
        { value: 'flow', label: '评分工作流', icon: Workflow },
        ...(reportId ? [{ value: 'result' as const, label: '实验报告', icon: ChartNoAxesColumn }] : []),
      ]} />}
      {view === 'pick' && <button className="btn" onClick={() => setView('flow')}><Workflow />评分工作流</button>}
      <div className="lab-row lab-push">
        {history.error ? <button className="btn" onClick={history.reload}>重试读取历史</button> : <SelectMenu ariaLabel="实验历史" value={undefined}
          disabled={!history.data?.length} placeholder={'实验历史' + (history.data ? ' (' + history.data.length + ')' : '')} onChange={id => showReport(id, true)}
          options={(history.data ?? []).map(r => ({ value: r.id, label: r.title, icon: History, description: fmtDate(r.startedAt) + ' · ' + reportStatus[r.status] + ' · ' + r.completed + '/' + r.total }))} />}
        {(view === 'fork' || view === 'flow') && (plan && canFork ? <button className="btn btn-primary" disabled={busy} onClick={() => {
          if (issue) return toast('还不能运行', { body: issue, tone: 'failed' })
          setLaunchError('')
          showConfirm(true)
        }}><Play />重跑并对比</button> : <button className="btn btn-primary" onClick={back}>选择输入</button>)}
      </div>
    </div>
    {view === 'pick' ? kind === 'node' ? <TaskOverview open={open} />
      : <LabPicker kind={kind} initialScope={scope} pick={next => {
        if (quickRule(flow)) setFlow(applyQuickRule(flow))
        pick(next)
      }} />
      : view === 'result' ? <LabResults source={source} key={reportId} id={reportId} restore={restore} onDone={history.reload} onDeleted={() => {
        setOrigin(undefined)
        setDrafts({})
        setReportId('')
        selectStep(undefined)
        setQuery(labParams)
        setView('pick')
        history.reload()
      }} />
      : <>
        {source && <div className="lab-row lab-ident">
          <b>{info}</b><span className="truncate">{source.title}</span>
          {step && <span className="lab-push lab-meta">步骤 {steps.indexOf(step) + 1} / {steps.length} · <code>{source.fingerprint.slice(0, 10)}</code></span>}
        </div>}
        {source?.context.warning && <p className="lab-warning">{source.context.warning}</p>}
        {missed && <p className="lab-warning">没有找到指定调用，已显示其他可用步骤，请核对后再创建分支。</p>}
        {view === 'flow' ? <LabFlow flow={flow} setFlow={setFlow} onRun={canFork ? () => setView('fork') : undefined} onPick={back} />
          : sourceQuery.error ? <ErrorState error={sourceQuery.error} onRetry={sourceQuery.reload} />
          : !source ? <SkeletonRows rows={5} />
          : !step || !plan ? <EmptyState compact title="没有可回放的步骤" action={<button className="btn" onClick={sourceQuery.reload}>刷新记录</button>} />
          : view === 'fork' && canFork ? <LabFork source={source} step={step} plan={plan} options={options} patch={patch} expectation={expectation} />
          : <LabTrace source={source} step={step} select={choose} fork={() => { choose(step); setView('fork') }} expectation={expectation} />}
      </>}
    {plan && step && <Dialog open={confirm} title="运行回放实验" dismissible={!busy} onClose={() => showConfirm(false)}
      description={(space.data?.name || spaceId || '当前空间') + ' · ' + levelName[step.level] + ' · ' + trialCount(plan) + ' 次独立执行'}
      footer={<><button disabled={busy} className="btn" onClick={() => showConfirm(false)}>返回修改</button><button className="btn btn-primary" disabled={busy || !!issue} onClick={() => void start()}><Play />{busy ? '正在提交' : '确认运行'}</button></>}>
      <div className="lab-stack">
        <p>{plan.agents.map((a, i) => (i ? 'B · ' : 'A · ') + agentLabel(a)).join('　')}{plan.judge && flow.nodes.some(n => n.kind === 'judge') ? '　裁判 · ' + agentLabel(plan.judge) : ''}</p>
        <p>发送所选步骤的 {step.messages.length} 条消息{step.tools ? '及工具定义' : ''}。{changed(plan) && '原始输入和修改后的输入分别运行。'}会产生模型用量，逐轮输入和结果保存到你的实验历史。</p>
        {source?.personal && <p className="lab-warn">包括个人会话中的历史、资料和工具回执。请确认适合发送给所选空间的模型服务。</p>}
        {step.warning && <p>{step.warning}</p>}
        {step.masked && <p>已遮盖检测到的凭据。请再次检查输入中的敏感信息。</p>}
        {launchError && <p role="alert" className="lab-fail">{launchError}</p>}
      </div>
    </Dialog>}
  </div>
}
