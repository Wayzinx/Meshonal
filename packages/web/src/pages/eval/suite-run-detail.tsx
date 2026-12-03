import { useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, ClipboardPlus, Cpu, HelpCircle, Wrench, XCircle } from 'lucide-react'
import type { EvalSuiteRun, EvalSuiteTrial } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { Drawer, EmptyState, ErrorState, Segmented, Skeleton, toast } from '../../components/ui'
import { fmtDuration, fmtTokens } from '../../lib/format'

const pct = (v: number) => `${(v * 100).toFixed(1)}%`

const LAYER_LABEL: Record<string, string> = {
  deterministic: 'L1 确定性',
  trajectory: 'L2 轨迹',
  rubric: 'L3 评委',
}

function OutcomeBadge({ outcome }: { outcome: 'pass' | 'fail' | 'insufficient' }) {
  if (outcome === 'pass') return <span className="st-badge is-pass"><CheckCircle2 /> 通过</span>
  if (outcome === 'fail') return <span className="st-badge is-fail"><XCircle /> 失败</span>
  return <span className="st-badge is-ins"><HelpCircle /> 证据不足</span>
}

function TrialCard({
  suiteId,
  runId,
  caseTitle,
  trial,
}: {
  suiteId: string
  runId: string
  caseTitle: string
  trial: EvalSuiteTrial
}) {
  const ds = useSource()
  const [open, setOpen] = useState(trial.outcome !== 'pass')
  const [sending, setSending] = useState(false)

  async function sendToAnnotations() {
    setSending(true)
    try {
      const res = await ds.sampleEvalAnnotations({
        suiteId,
        runId,
        caseId: trial.caseId,
        repeat: trial.repeat,
        limit: 1,
      })
      toast(res.added.length ? '已送入人工标注队列' : '该 Trial 已在标注队列中', {
        body: `${caseTitle} (#${trial.repeat + 1})`,
        tone: res.added.length ? 'success' : undefined,
      })
    } catch (e) {
      toast('送入标注队列失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setSending(false)
    }
  }

  const totalTok = (trial.usage.inputTokens ?? 0) + (trial.usage.outputTokens ?? 0)

  return (
    <div className={`st-trial is-${trial.outcome}`}>
      <div className="st-trial-head" onClick={() => setOpen((v) => !v)} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setOpen((v) => !v)}>
        {open ? <ChevronDown className="st-trial-chev" /> : <ChevronRight className="st-trial-chev" />}
        <OutcomeBadge outcome={trial.outcome} />
        <b className="truncate">{caseTitle}</b>
        <span className="mono faint">#{trial.repeat + 1}</span>
        <span style={{ flex: 1 }} />
        <span className="mono num">{trial.score}分</span>
        <span className="mono faint num">{fmtTokens(totalTok)}</span>
        <span className="mono faint num">{fmtDuration(trial.durationMs)}</span>
      </div>

      {open && (
        <div className="st-trial-body">
          <div className="st-trial-actions">
            <span className="mono faint">trace: {trial.trace.traceId}</span>
            <button type="button" className="btn btn-xs" disabled={sending} onClick={() => void sendToAnnotations()}>
              <ClipboardPlus /> {sending ? '加入中…' : '送入人工标注队列'}
            </button>
          </div>

          {trial.error && (
            <div className="st-trial-err">
              <AlertTriangle /> 执行错误：{trial.error}
            </div>
          )}

          <div className="st-trial-sec">
            <h5>三层 Grader 检查明细</h5>
            {trial.grade.checks.length === 0 ? (
              <p className="faint">无明细项</p>
            ) : (
              <ul className="st-checks">
                {trial.grade.checks.map((ch, idx) => (
                  <li key={`${ch.id}-${idx}`} className={`st-check is-${ch.outcome}`}>
                    <span className="st-layer-tag">{LAYER_LABEL[ch.layer] ?? ch.layer}</span>
                    <span className="mono">{ch.id}</span>
                    <OutcomeBadge outcome={ch.outcome} />
                    <span className="mono num faint">{ch.score}分</span>
                    {ch.reason && <span className="st-check-reason">{ch.reason}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {trial.trace.spans.length > 0 && (
            <div className="st-trial-sec">
              <h5>执行轨迹 Span（{trial.trace.spans.length}）</h5>
              <ul className="st-spans">
                {trial.trace.spans.map((sp) => (
                  <li key={sp.id} className={`st-span is-${sp.status}`}>
                    {sp.kind === 'tool' ? <Wrench /> : <Cpu />}
                    <span className="mono st-span-kind">{sp.kind}</span>
                    <b className="truncate">{sp.name}</b>
                    <span className="mono faint num">{sp.durationMs ? fmtDuration(sp.durationMs) : '—'}</span>
                    {sp.error && <span className="sc-bad truncate">{sp.error}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {trial.trace.bottlenecks.length > 0 && (
            <div className="st-trial-sec">
              <h5>轨迹卡点 / 异常信号</h5>
              <ul className="st-warn-list">
                {trial.trace.bottlenecks.map((b, i) => (
                  <li key={i}>[{b.kind}] {b.summary}</li>
                ))}
              </ul>
            </div>
          )}

          {(trial.trace.input !== undefined || trial.trace.output !== undefined) && (
            <div className="st-trial-io">
              {trial.trace.input !== undefined && (
                <div>
                  <span className="faint">输入</span>
                  <pre className="stw-pre">{typeof trial.trace.input === 'string' ? trial.trace.input : JSON.stringify(trial.trace.input, null, 2)}</pre>
                </div>
              )}
              {trial.trace.output !== undefined && (
                <div>
                  <span className="faint">输出</span>
                  <pre className="stw-pre">{typeof trial.trace.output === 'string' ? trial.trace.output : JSON.stringify(trial.trace.output, null, 2)}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function SuiteRunDetailDrawer({
  suiteId,
  runId,
  onClose,
}: {
  suiteId: string
  runId?: string
  onClose: () => void
}) {
  const q = useAsync<EvalSuiteRun | undefined>(
    (ds) => (runId ? ds.evalSuiteRun(suiteId, runId) : Promise.resolve(undefined)),
    [suiteId, runId],
  )
  const [filter, setFilter] = useState<'all' | 'fail' | 'pass'>('all')

  const run = q.data
  const titles = new Map((run?.cases ?? []).map((c) => [c.caseId, c.title]))
  const trials = (run?.trials ?? []).filter((t) =>
    filter === 'all' ? true : filter === 'pass' ? t.outcome === 'pass' : t.outcome !== 'pass',
  )

  return (
    <Drawer
      open={!!runId}
      onClose={onClose}
      width={700}
      title={run ? `${run.targetLabel} · Trial Trace 明细` : '基准运行明细'}
      description={run ? `run=${run.id} · recipe=${run.targetRecipeKey ?? '—'} · casesHash=${run.snapshot.casesHash.slice(0, 8)} · graderHash=${run.snapshot.graderHash.slice(0, 8)}` : undefined}
    >
      {q.error && !run && <ErrorState error={q.error} onRetry={q.reload} />}
      {!run && !q.error && <div className="st-wrap"><Skeleton h={72} /><Skeleton h={180} /></div>}
      {run && (
        <div className="st-drawer-body">
          <div className="st-kpis">
            <div className="st-kpi">
              <span className="faint">Pass@1</span>
              <b className="mono num">{pct(run.summary.passAt1.rate)}</b>
              <span className="mono faint num">{run.summary.passedTrials}/{run.summary.totalTrials}</span>
            </div>
            <div className="st-kpi">
              <span className="faint">Pass^{run.summary.passPowK.k}</span>
              <b className="mono num is-ok">{pct(run.summary.passPowK.rate)}</b>
              <span className="mono faint num">{run.summary.passPowK.passedCases}/{run.summary.passPowK.totalCases} 用例</span>
            </div>
            <div className="st-kpi">
              <span className="faint">均值 Token</span>
              <b className="mono num">{fmtTokens(run.summary.avgTokensPerTrial)}</b>
              <span className="mono faint num">P95 {fmtDuration(run.summary.latencyMs.p95)}</span>
            </div>
          </div>

          <div className="st-sec-head">
            <Segmented
              size="sm"
              ariaLabel="筛选 Trial"
              value={filter}
              onChange={(v) => setFilter(v as 'all' | 'fail' | 'pass')}
              options={[
                { value: 'all', label: `全部 (${run.trials.length})` },
                { value: 'fail', label: `失败/不足 (${run.trials.filter((t) => t.outcome !== 'pass').length})` },
                { value: 'pass', label: `通过 (${run.trials.filter((t) => t.outcome === 'pass').length})` },
              ]}
            />
            <span className="faint st-hint">展开任意 Trial 可检查 L1/L2/L3 断言、Span 轨迹并一键送入人工标注队列</span>
          </div>

          {trials.length === 0 ? (
            <EmptyState title="当前筛选下没有 Trial" body="切换筛选条件查看其它试跑记录。" compact />
          ) : (
            <div className="st-trials">
              {trials.map((t) => (
                <TrialCard key={`${t.caseId}-${t.repeat}`} suiteId={suiteId} runId={run.id} caseTitle={titles.get(t.caseId) ?? t.caseId} trial={t} />
              ))}
            </div>
          )}
        </div>
      )}
    </Drawer>
  )
}
