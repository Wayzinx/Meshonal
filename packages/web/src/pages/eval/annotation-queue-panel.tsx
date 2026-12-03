import { useState } from 'react'
import { AlertTriangle, CheckCircle2, ClipboardCheck, Scale, ListFilter, ThumbsDown, ThumbsUp, Trash2 } from 'lucide-react'
import type { EvalAnnotationItem } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { EmptyState, ErrorState, Segmented, Skeleton, toast } from '../../components/ui'
import { fmtRelative } from '../../lib/format'

const pct = (v: number) => `${(v * 100).toFixed(1)}%`

export function AnnotationQueuePanel({
  suiteId,
  latestRunId,
}: {
  suiteId?: string
  latestRunId?: string
}) {
  const ds = useSource()
  const [status, setStatus] = useState<'all' | 'pending' | 'labeled'>('all')
  const [scopeAll, setScopeAll] = useState(false)
  const q = useAsync(
    (s) => s.evalAnnotations({ status, suiteId: scopeAll ? undefined : suiteId }),
    [status, suiteId, scopeAll],
  )
  const [sampling, setSampling] = useState(false)
  const [calibrating, setCalibrating] = useState(false)
  const [notes, setNotes] = useState<Record<string, string>>({})

  async function sampleFromRun() {
    if (!suiteId) return
    setSampling(true)
    try {
      const res = await ds.sampleEvalAnnotations({ suiteId, runId: latestRunId, limit: 8 })
      toast(res.added.length ? `已抽样 ${res.added.length} 条真实 Trial 进入标注队列` : '最近运行中的样本已全部在队列中', {
        tone: res.added.length ? 'success' : undefined,
      })
      q.reload()
    } catch (e) {
      toast('抽样失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setSampling(false)
    }
  }

  async function label(item: EvalAnnotationItem, patch: { humanOutcome?: 'pass' | 'fail'; split?: 'dev' | 'holdout'; status?: 'labeled' | 'skipped' | 'pending' }) {
    try {
      await ds.labelEvalAnnotation(item.id, { ...patch, humanNote: notes[item.id] ?? item.humanNote })
      q.reload()
    } catch (e) {
      toast('保存标注失败', { body: (e as Error).message, tone: 'failed' })
    }
  }

  async function remove(id: string) {
    try {
      await ds.deleteEvalAnnotation(id)
      q.reload()
    } catch (e) {
      toast('删除失败', { body: (e as Error).message, tone: 'failed' })
    }
  }

  async function runCalibration() {
    setCalibrating(true)
    try {
      const res = await ds.calibrateEvalAnnotations({ suiteId: scopeAll ? undefined : suiteId })
      toast(res.report.ready ? '评委校准通过' : '评委校准发现告警', {
        body: `已基于 ${res.sampleCount} 条真实人工标注完成留出集检验`,
        tone: res.report.ready ? 'success' : undefined,
      })
      q.reload()
    } catch (e) {
      toast('评委校准失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setCalibrating(false)
    }
  }

  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!q.data) return <div className="st-wrap"><Skeleton h={100} /><Skeleton h={180} /></div>

  const items = q.data.items
  const cal = q.data.latestCalibration
  const labeledCount = items.filter((i) => i.status === 'labeled').length

  return (
    <div className="st-wrap">
      <div className="st-sec-head">
        <div className="st-btn-row">
          <Segmented
            size="sm"
            ariaLabel="标注状态筛选"
            value={status}
            onChange={(v) => setStatus(v as 'all' | 'pending' | 'labeled')}
            options={[
              { value: 'all', label: '全部' },
              { value: 'pending', label: '待标注' },
              { value: 'labeled', label: '已标注' },
            ]}
          />
          {suiteId && (
            <button type="button" className="btn btn-xs" onClick={() => setScopeAll((v) => !v)}>
              {scopeAll ? '当前：全部套件样本' : `当前：仅 ${suiteId}`}
            </button>
          )}
        </div>
        <div className="st-btn-row">
          {suiteId && latestRunId && (
            <button type="button" className="btn btn-xs" disabled={sampling} onClick={() => void sampleFromRun()}>
              <ListFilter /> {sampling ? '抽样中…' : '从最近运行抽样'}
            </button>
          )}
          <button type="button" className="btn btn-xs btn-primary" disabled={calibrating} onClick={() => void runCalibration()}>
            <Scale /> {calibrating ? '校准中…' : `基于真实标注校准评委 (${labeledCount})`}
          </button>
        </div>
      </div>

      {cal && (
        <section className={`card st-cal ${cal.report.ready ? 'is-ok' : 'is-warn'}`}>
          <div className="st-sec-head">
            <h4>
              {cal.report.ready ? <CheckCircle2 /> : <AlertTriangle />} 真实评委校准结论（{cal.sampleCount} 条人工样本 · {fmtRelative(cal.calibratedAt)}）：
              {cal.report.ready ? '留出集达标，可作为门禁裁判' : '存在告警，需先扩充标注或调优 Rubric'}
            </h4>
            <span className="mono faint num">
              Holdout n={cal.report.holdout.n} · 误放行率 FAR {pct(cal.report.holdout.falseAcceptRate)} · 误杀率 FRR {pct(cal.report.holdout.falseRejectRate)} · Kappa {cal.report.holdout.cohensKappa.toFixed(2)} · F1 {pct(cal.report.holdout.f1)}
            </span>
          </div>
          {cal.report.warnings.length > 0 && (
            <ul className="st-warn-list">
              {cal.report.warnings.map((w) => <li key={w}>{w}</li>)}
            </ul>
          )}
        </section>
      )}

      {items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={ClipboardCheck}
            title="人工标注队列为空"
            body="点击「从最近运行抽样」（优先抽取失败、证据不足与边界分 Trial），人工核对裁判结果后即可运行真实的 Meta-Eval 评委校准。"
          />
        </div>
      ) : (
        <div className="st-ann-list">
          {items.map((item) => {
            const fpDanger = item.status === 'labeled' && item.humanOutcome === 'fail' && item.judgeOutcome === 'pass'
            const mismatch = item.status === 'labeled' && item.humanOutcome && item.humanOutcome !== item.judgeOutcome
            return (
              <article key={item.id} className={`card st-ann-card${fpDanger ? ' is-fp' : mismatch ? ' is-mismatch' : ''}`}>
                <div className="st-sec-head">
                  <div className="st-btn-row">
                    <b>{item.title}</b>
                    <span className="st-tag-pill mono">裁判：{item.judgeOutcome}{item.judgeScore !== undefined ? ` (${item.judgeScore}分)` : ''}</span>
                    {item.status === 'labeled' && (
                      <span className={`st-tag-pill mono ${item.humanOutcome === 'pass' ? 'is-pos' : 'is-neg'}`}>
                        人工：{item.humanOutcome}
                      </span>
                    )}
                    {fpDanger && <span className="sc-bad">⚠ 裁判误放行 (FP)</span>}
                  </div>
                  <div className="st-btn-row">
                    <button
                      type="button"
                      className="btn btn-xs"
                      title="切换 dev（调优集）/ holdout（留出验收集）"
                      onClick={() => void label(item, { split: item.split === 'holdout' ? 'dev' : 'holdout' })}
                    >
                      {item.split === 'holdout' ? 'Holdout 留出集' : 'Dev 调优集'}
                    </button>
                    <button type="button" className="btn btn-xs btn-ghost" title="移除" onClick={() => void remove(item.id)}>
                      <Trash2 />
                    </button>
                  </div>
                </div>

                {(item.inputSummary || item.outputSummary) && (
                  <div className="st-ann-io">
                    {item.inputSummary && <div><span className="faint">输入：</span><span className="mono">{item.inputSummary}</span></div>}
                    {item.outputSummary && <div><span className="faint">输出：</span><span className="mono">{item.outputSummary}</span></div>}
                  </div>
                )}

                {item.judgeReasons && item.judgeReasons.length > 0 && (
                  <div className="st-ann-reasons mono faint">
                    {item.judgeReasons.join(' | ')}
                  </div>
                )}

                <div className="st-ann-foot">
                  <input
                    className="input"
                    placeholder="标注备注（可选：记录裁判误判原因，便于迭代 Rubric）"
                    value={notes[item.id] ?? item.humanNote ?? ''}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className={`btn btn-xs${item.humanOutcome === 'pass' ? ' btn-primary' : ''}`}
                    onClick={() => void label(item, { humanOutcome: 'pass', status: 'labeled' })}
                  >
                    <ThumbsUp /> 人工判通过
                  </button>
                  <button
                    type="button"
                    className={`btn btn-xs${item.humanOutcome === 'fail' ? ' btn-danger' : ''}`}
                    onClick={() => void label(item, { humanOutcome: 'fail', status: 'labeled' })}
                  >
                    <ThumbsDown /> 人工判失败
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}
