import { useEffect, useState } from 'react'
import { ArrowRight, Download, GitBranch, Square, Trash2 } from 'lucide-react'
import type { LabReport, LabTrial, LabVariant, LabSource } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { Dialog, ErrorState, Meter, Segmented, SkeletonRows, toast } from '../../components/ui'
import { fmtCost, fmtDateTime, fmtDuration, fmtTokens } from '../../lib/format'
import { agentLabel, contrasts, firstDifference, pairStats, reportStatus } from './lab-model'
import { LabDeltas } from './lab-deltas'
import { titles } from './lab-graph'

const trialLabels = { running: '执行中', blocked: '证据不足', error: '执行失败', cancelled: '已取消', completed: '已完成' }
const verdictNames = { insufficient: '证据不足', pass: '通过', fail: '未通过' }

function download(report: LabReport) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'replay-' + report.id + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Trial({ report, trial, variant, restore, difference }: {
  report: LabReport; trial?: LabTrial; variant: LabVariant; restore: Restore; difference?: string
}) {
  const score = trial?.verdict
  const usage = trial?.usage
  const at = difference && trial?.spans.find(s => s.kind === 'llm' && s.attributes?.stepId === difference)?.attributes?.snapshotId
  const label = score?.scope === 'manual' ? '人工比较' : score ? verdictNames[score.outcome] : trial ? trialLabels[trial.status] : report.status === 'running' ? '待执行' : '未执行'
  return <section className="lab-stack lab-trial">
    <div className="lab-row">
      <h3><span className="mono">{variant.id}</span> · {variant.edited ? '修改后' : '原始输入'}</h3>
      <strong className={'lab-push lab-' + (score?.outcome || trial?.status || '')}>{score?.score !== undefined && <span className="mono">{score.score} 分 · </span>}{label}</strong>
    </div>
    <div className="lab-meta lab-row">
      <span>{agentLabel(variant.agent)}</span>
      {trial?.reportedModel && <span>实际 {trial.reportedModel}</span>}
      {trial?.resolvedModel && !trial.reportedModel && <span>请求 {trial.resolvedModel}</span>}
      {trial?.execution === 'agent' && <span>执行器输入</span>}
      {trial?.durationMs !== undefined && <span>{fmtDuration(trial.durationMs)}</span>}
      {usage && <span>{usage.estimated ? '约 ' : ''}{fmtTokens(usage.inputTokens)} 入 · {fmtTokens(usage.outputTokens)} 出</span>}
      {usage?.costUsd !== undefined && <span>{usage.unpricedTokens ? '≥ ' : ''}{fmtCost(usage.costUsd)}</span>}
    </div>
    {trial?.error && <p className="lab-warning">{trial.error}</p>}
    {trial?.contextWarning && <p className="lab-warning">{trial.contextWarning}</p>}
    {trial?.contextHash && <div className="lab-row">
      <button className="btn btn-sm" onClick={() => restore(report, typeof at === 'string' ? at : undefined, trial)}>
        <GitBranch />回放 {variant.id} {at ? '分歧步骤' : '分支'}
      </button>
    </div>}
    {trial?.status === 'running' && <SkeletonRows rows={2} />}
    {trial?.output !== undefined && <pre className="lab-answer">{trial.output || '空输出'}</pre>}
    {!!score?.checks.length && <div className="lab-checks">
      {score.checks.map(c => {
        const rule = report.plan.workflow.nodes.find(n => n.id === c.id)
        return <div key={c.id}>
          <strong className={'lab-' + c.outcome}>{verdictNames[c.outcome]}</strong>
          <div><b>{rule ? titles[rule.kind] : c.id} {c.score !== undefined ? c.score + ' 分' : ''}</b><p>{c.reason}</p>
            {c.excerpt && <code>{c.excerpt}</code>}
          </div>
        </div>
      })}
    </div>}
    {trial && <details className="lab-details">
      <summary>执行证据 · {trial.spans.length} 条记录</summary>
      <div className="lab-meta">
        <p>输入指纹 <code>{variant.inputHash}</code></p>
        <p>配方 <code>{variant.recipeKey}</code></p>
        {trial.invocationId && <p>调用 <code>{trial.invocationId}</code></p>}
        {trial.isolation?.mode && <p>隔离 <code>{trial.isolation.mode}</code></p>}
        {trial.judgeInvocationId && <p>裁判 {trial.judgeModel} · <code>{trial.judgeInvocationId}</code> {trial.judgeUsage && fmtTokens(trial.judgeUsage.inputTokens + trial.judgeUsage.outputTokens) + ' tokens'}</p>}
      </div>
      {trial.spans.map((s, i) => <details key={i} className="lab-span">
        <summary>{s.name} · {s.attributes?.recorded ? '历史回执' : s.status === 'skipped' ? '未执行' : s.status}
          {s.attributes?.difference ? ' · 较原记录' + String(s.attributes.difference) : ''}</summary>
        <pre>{[s.input, s.output, s.error].filter(Boolean).map(v => typeof v === 'string' ? v : JSON.stringify(v)).join('\n')}</pre>
      </details>)}
    </details>}
  </section>
}

type Restore = (r: LabReport, stepId?: string, trial?: LabTrial) => void

function Results({ report, restore, source }: { report: LabReport; restore: Restore; source?: LabSource }) {
  const [round, setRound] = useState('1')
  const pairs = contrasts(report)
  const [pair, setPair] = useState('0')
  const selected = pairs[Number(pair)]
  const variants = selected ? report.variants.filter(v => v.id === selected[0] || v.id === selected[1]) : report.variants
  const stats = selected && pairStats(report, selected[0], selected[1])
  const find = (id: string) => report.trials.find(t => t.variant === id && t.repeat === Number(round))
  const diff = selected && firstDifference(find(selected[0]), find(selected[1]))
  const manual = !report.plan.workflow.nodes.some(n => !['input', 'agent', 'aggregate'].includes(n.kind))
  const process = report.trials.some(t => t.verdict?.scope === 'trajectory')
  const mixed = new Set(report.trials.map(t => t.execution).filter(Boolean)).size > 1
  return <>
    <div className="lab-row">
      <span>第 {report.step.round} 轮 · {report.plan.mode === 'single' ? '单步' : '续跑'}</span>
      <span className="faint">{fmtDateTime(report.startedAt)}</span>
      <span className="lab-warn">{report.simulated ? '含模拟结果' : manual ? '人工比较' : process ? '仅过程评分' : '单样本探索'}</span>
      <button className="btn btn-sm lab-push" onClick={() => download(report)}><Download />导出 JSON</button>
      <button className="btn btn-sm" onClick={() => restore(report)}><GitBranch />继续优化</button>
    </div>
    {report.error && <p className="lab-warning">{report.error}</p>}
    {mixed && <p className="lab-warning">这组实验混用了原生消息与执行器文本输入，差异也可能来自输入格式和工具能力。</p>}
    <details className="lab-details">
      <summary>输入修改与评分流程 · 版本 <code>{report.graderKey.slice(0, 10)}</code></summary>
      <p>原始输入版本 <code>{report.plan.fingerprint}</code></p>
      {report.plan.instruction && <pre>追加系统指令{'\n'}{report.plan.instruction}</pre>}
      {!!report.plan.excludedTools?.length && <p>移除工具 {report.plan.excludedTools.join('、')}</p>}
      {report.plan.edits.map(e => <pre key={e.index}>消息 {e.index + 1}{'\n'}{e.content ?? '已移除'}</pre>)}
      <pre>{JSON.stringify(report.plan.workflow, null, 2)}</pre>
    </details>
    {pairs.length > 1 && <div className="lab-row"><Segmented ariaLabel="比较分支" value={pair} onChange={setPair}
      options={pairs.map(([a, b], i) => ({ value: String(i), label: a + ' / ' + b }))} /></div>}
    {selected && stats && <div className="lab-row lab-contrast">
      <strong>{selected[2]}</strong>
      <span className="mono">{selected[0]}</span><ArrowRight size={14} /><span className="mono">{selected[1]}</span>
      {manual ? <span>未设置评分规则，请比较两侧输出。</span> : stats.delta !== undefined ? <>
        <strong className={stats.delta > 0 ? 'lab-pass' : stats.delta < 0 ? 'lab-fail' : ''}>平均分 {stats.delta > 0 ? '+' : ''}{stats.delta}</strong>
        <span>转为通过 {stats.wins} · 转为失败 {stats.losses}</span>
        <span className="faint">有效配对 {stats.total}/{report.plan.repeats}</span>
      </> : <span className="faint">暂无可配对的评分结果</span>}
    </div>}
    {diff && <div className="lab-row">
      <span>首次分歧出现在第 {diff.round} 轮，{diff.label}。</span>
      <button className="btn btn-sm" onClick={() => restore(report, diff.stepId)}>查看原始上下文<ArrowRight /></button>
    </div>}
    {report.plan.repeats > 1 && <div className="lab-row"><Segmented ariaLabel="查看重复轮次" value={round} size="sm" onChange={setRound}
      options={Array.from({ length: report.plan.repeats }, (_, i) => ({ value: String(i + 1), label: '第 ' + (i + 1) + ' 次' }))} /></div>}
    <LabDeltas report={report} source={source} a={selected && find(selected[0])} b={selected && find(selected[1])} />
    <div className={'lab-results' + (variants.length === 1 ? ' single' : '')}>
      {variants.map(v => <Trial key={v.id + round} report={report} variant={v} trial={find(v.id)} restore={restore} difference={diff?.stepId} />)}
    </div>
  </>
}

export function LabResults({ id, restore, source, onDone, onDeleted }: { id: string; source?: LabSource; restore: Restore; onDone: () => void; onDeleted: () => void }) {
  const ds = useSource()
  const q = useAsync(s => s.labReport(id), [id])
  const [cancelling, setCancelling] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const report = q.data
  useEffect(() => {
    if (!report) return
    if (report.status !== 'running') { onDone(); return }
    if (q.loading || q.error) return
    const timer = setTimeout(q.reload, 850)
    return () => clearTimeout(timer)
  }, [report, q.loading, q.error])
  async function cancel() {
    setCancelling(true)
    try { await ds.cancelLab(id); q.reload() }
    catch (error) { toast('取消失败', { tone: 'failed', body: (error as Error).message }); setCancelling(false) }
  }
  async function remove() {
    setDeleting(true)
    try {
      await ds.deleteLab(id)
      onDeleted()
      toast('已删除实验和分支快照', { tone: 'success' })
    } catch (error) {
      toast('删除失败', { tone: 'failed', body: (error as Error).message })
      setDeleting(false)
    }
  }
  if (q.error && !report) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!report) return <SkeletonRows rows={5} />
  return <div className="lab-surface lab-stack">
    <div className="lab-row">
      <h2>{report.title}</h2>
      <span role="status">{reportStatus[report.status]} · {report.completed}/{report.total}</span>
      {report.status === 'running' && <button className="btn lab-push" disabled={cancelling} onClick={() => void cancel()}><Square />{cancelling ? '正在取消' : '取消实验'}</button>}
      {report.status !== 'running' && <button className="btn btn-ghost btn-sm lab-push" onClick={() => setConfirmDelete(true)}><Trash2 />删除实验</button>}
    </div>
    {report.status === 'running' && <Meter value={report.completed / report.total} tone="running" />}
    {q.error && <ErrorState compact error={q.error} onRetry={q.reload} />}
    <Results report={report} restore={restore} source={source} />
    <Dialog open={confirmDelete} title="删除这次实验？" onClose={() => setConfirmDelete(false)} dismissible={!deleting}
      footer={<><button className="btn" onClick={() => setConfirmDelete(false)} disabled={deleting}>取消</button>
        <button className="btn btn-danger" disabled={deleting} onClick={() => void remove()}>确认删除</button></>}>
      <p>本次报告和分支快照将永久删除。原始任务、会话和已另存的实验仍会保留。依赖这些快照的后续实验将无法重新载入原始输入。</p>
    </Dialog>
  </div>
}
