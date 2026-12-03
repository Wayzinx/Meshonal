import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Gauge, GitCompareArrows, Scale, TrendingUp } from 'lucide-react'
import type { EvalSuiteComparison, EvalSuiteRun, JudgeCalibrationReport } from '@meshonal/core'
import { useAsync, useSource, type EvalSuiteOverview } from '../../api'
import { EmptyState, ErrorState, Segmented, Skeleton, toast } from '../../components/ui'
import { fmtDuration, fmtRelative, fmtTokens } from '../../lib/format'
import './suites-tab.css'

const pct = (v: number) => `${(v * 100).toFixed(1)}%`
const signPct = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}pp`
const signRatio = (v?: number) => (v === undefined ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)}%`)

const KIND_LABEL: Record<string, string> = {
  workflow: 'Workflow 端到端',
  steward: '管家 Super Agent',
  skill: 'Skill 技能',
  node: '写型节点',
  lead: '需求 Lead',
}

/** 计算帕累托前沿（越左 Token 越低、越上 Pass^k 越高为优）。 */
function paretoIds(runs: EvalSuiteRun[]): Set<string> {
  const frontier = new Set<string>()
  for (const a of runs) {
    const dominated = runs.some(
      (b) =>
        b.id !== a.id &&
        b.summary.avgTokensPerTrial <= a.summary.avgTokensPerTrial &&
        b.summary.passPowK.rate >= a.summary.passPowK.rate &&
        (b.summary.avgTokensPerTrial < a.summary.avgTokensPerTrial || b.summary.passPowK.rate > a.summary.passPowK.rate),
    )
    if (!dominated) frontier.add(a.id)
  }
  return frontier
}

function ParetoChart({ runs, selectedIds }: { runs: EvalSuiteRun[]; selectedIds: Set<string> }) {
  const frontier = useMemo(() => paretoIds(runs), [runs])
  if (runs.length < 2) return null
  const W = 520, H = 200, padL = 44, padR = 20, padT = 18, padB = 30
  const maxTok = Math.max(1000, ...runs.map((r) => r.summary.avgTokensPerTrial)) * 1.12
  const minTok = Math.max(0, Math.min(...runs.map((r) => r.summary.avgTokensPerTrial)) * 0.85)
  const xOf = (tok: number) => padL + ((tok - minTok) / Math.max(1, maxTok - minTok)) * (W - padL - padR)
  const yOf = (rate: number) => padT + (1 - Math.max(0, Math.min(1, rate))) * (H - padT - padB)

  const frontierPts = runs
    .filter((r) => frontier.has(r.id))
    .sort((a, b) => a.summary.avgTokensPerTrial - b.summary.avgTokensPerTrial)
    .map((r) => `${xOf(r.summary.avgTokensPerTrial).toFixed(1)},${yOf(r.summary.passPowK.rate).toFixed(1)}`)
    .join(' ')

  return (
    <div className="st-pareto">
      <div className="st-sec-head">
        <h4>
          <TrendingUp /> 质量-成本帕累托前沿（X：均值 Token · Y：Pass^k 稳定性）
        </h4>
        <span className="faint st-hint">越靠左上角性价比越高；实心绿点位于帕累托前沿</span>
      </div>
      <svg className="st-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="质量与成本帕累托散点图">
        {[0, 0.25, 0.5, 0.75, 1].map((y) => (
          <g key={y}>
            <line x1={padL} y1={yOf(y)} x2={W - padR} y2={yOf(y)} className="st-grid" />
            <text x={padL - 6} y={yOf(y) + 3} textAnchor="end" className="st-axis-txt">
              {Math.round(y * 100)}%
            </text>
          </g>
        ))}
        <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} className="st-axis" />
        <line x1={padL} y1={padT} x2={padL} y2={H - padB} className="st-axis" />
        {frontierPts && <polyline points={frontierPts} className="st-frontier-line" fill="none" />}
        {runs.map((r) => {
          const x = xOf(r.summary.avgTokensPerTrial)
          const y = yOf(r.summary.passPowK.rate)
          const isFront = frontier.has(r.id)
          const isSel = selectedIds.has(r.id)
          return (
            <g key={r.id}>
              <circle cx={x} cy={y} r={isSel ? 6.5 : 5} className={`st-pt${isFront ? ' is-front' : ''}${isSel ? ' is-sel' : ''}`}>
                <title>{`${r.targetLabel}\nPass^${r.summary.passPowK.k}: ${pct(r.summary.passPowK.rate)} · Pass@1: ${pct(r.summary.passAt1.rate)}\n均值 Token: ${fmtTokens(r.summary.avgTokensPerTrial)} · 耗时: ${fmtDuration(r.summary.latencyMs.avg)}`}</title>
              </circle>
              <text x={x + 8} y={y + 3} className="st-pt-lbl">
                {r.targetLabel.length > 18 ? `${r.targetLabel.slice(0, 17)}…` : r.targetLabel}
              </text>
            </g>
          )
        })}
        <text x={(padL + W - padR) / 2} y={H - 6} textAnchor="middle" className="st-axis-txt">
          均值 Token / Trial（{fmtTokens(Math.round(minTok))} → {fmtTokens(Math.round(maxTok))}）
        </text>
      </svg>
    </div>
  )
}

export function SuitesTab() {
  const ds = useSource()
  const q = useAsync((s) => s.evalSuites(), [])
  const [suiteId, setSuiteId] = useState<string>('')
  const [baseId, setBaseId] = useState<string>('')
  const [candId, setCandId] = useState<string>('')
  const [diff, setDiff] = useState<EvalSuiteComparison>()
  const [cal, setCal] = useState<JudgeCalibrationReport>()
  const [busyDiff, setBusyDiff] = useState(false)

  const suites = q.data ?? []
  const current: EvalSuiteOverview | undefined = suites.find((s) => s.suiteId === suiteId) ?? suites[0]

  useEffect(() => {
    if (!current) return
    setSuiteId(current.suiteId)
    setCandId(current.runs[0]?.id ?? '')
    setBaseId(current.runs[1]?.id ?? current.runs[0]?.id ?? '')
    setDiff(undefined)
  }, [current?.suiteId])

  useEffect(() => {
    if (!current || !baseId || !candId || baseId === candId) {
      setDiff(undefined)
      return
    }
    let alive = true
    setBusyDiff(true)
    ds.compareEvalSuites({ suiteId: current.suiteId, baselineRunId: baseId, candidateRunId: candId })
      .then((res) => { if (alive) setDiff(res) })
      .catch((e) => { if (alive) toast('无法对比运行', { body: (e as Error).message, tone: 'failed' }) })
      .finally(() => { if (alive) setBusyDiff(false) })
    return () => { alive = false }
  }, [ds, current?.suiteId, baseId, candId])

  async function runSampleCalibration() {
    const samples = [
      ...Array.from({ length: 6 }, (_, i) => ({ id: `dev-p-${i}`, split: 'dev' as const, humanOutcome: 'pass' as const, judgeOutcome: 'pass' as const })),
      ...Array.from({ length: 4 }, (_, i) => ({ id: `dev-f-${i}`, split: 'dev' as const, humanOutcome: 'fail' as const, judgeOutcome: 'fail' as const })),
      ...Array.from({ length: 6 }, (_, i) => ({ id: `ho-p-${i}`, split: 'holdout' as const, humanOutcome: 'pass' as const, judgeOutcome: 'pass' as const })),
      ...Array.from({ length: 4 }, (_, i) => ({ id: `ho-f-${i}`, split: 'holdout' as const, humanOutcome: 'fail' as const, judgeOutcome: 'fail' as const })),
    ]
    try {
      setCal(await ds.calibrateEvalJudge({ samples, judgeModel: 'evaluator-default' }))
    } catch (e) {
      toast('评委校准失败', { body: (e as Error).message, tone: 'failed' })
    }
  }

  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!q.data) return <div className="st-wrap"><Skeleton h={100} /><Skeleton h={200} /></div>
  if (!suites.length) {
    return (
      <div className="card">
        <EmptyState
          icon={Gauge}
          title="还没有基准套件运行记录"
          body="运行 npm run eval:workflow、npm run eval:steward 或 meshonal eval skill，或在运行 Trace 页点「沉淀为回归用例」后，这里会自动展示 Pass^k、帕累托前沿与基线 A/B 对比。"
        />
      </div>
    )
  }

  const latest = current?.latestRun

  return (
    <div className="st-wrap">
      <div className="ev-toolbar">
        <Segmented
          size="sm"
          ariaLabel="选择基准套件"
          value={current!.suiteId}
          onChange={(v) => setSuiteId(v)}
          options={suites.map((s) => ({ value: s.suiteId, label: `${s.suiteTitle} (${s.runCount})` }))}
        />
        <span className="faint ev-toolbar-hint">
          {KIND_LABEL[current!.kind] ?? current!.kind} · {current!.caseCount} 条用例 · 双快照锁定（用例集 + 配方 + 评分器）
        </span>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-xs" onClick={runSampleCalibration}>
          <Scale /> 试跑评委校准（Meta-Eval）
        </button>
      </div>

      {cal && (
        <section className={`card st-cal ${cal.ready ? 'is-ok' : 'is-warn'}`}>
          <div className="st-sec-head">
            <h4>
              {cal.ready ? <CheckCircle2 /> : <AlertTriangle />} 评委校准结论：{cal.ready ? '留出集达标，可作为门禁裁判' : '存在告警，需先调优 Rubric'}
            </h4>
            <span className="mono faint num">
              Holdout n={cal.holdout.n} · 误放行率 {pct(cal.holdout.falseAcceptRate)} · Kappa {cal.holdout.cohensKappa.toFixed(2)} · F1 {pct(cal.holdout.f1)}
            </span>
          </div>
          {cal.warnings.length > 0 && (
            <ul className="st-warn-list">
              {cal.warnings.map((w) => <li key={w}>{w}</li>)}
            </ul>
          )}
        </section>
      )}

      {latest && (
        <section className="card st-hero">
          <div className="st-kpis">
            <div className="st-kpi">
              <span className="faint">Pass@1（Wilson 95%）</span>
              <b className="mono num">{pct(latest.summary.passAt1.rate)}</b>
              <span className="mono faint num">{pct(latest.summary.passAt1.low)}–{pct(latest.summary.passAt1.high)} · n={latest.summary.passAt1.n}</span>
            </div>
            <div className="st-kpi">
              <span className="faint">Pass^{latest.summary.passPowK.k} 稳定性</span>
              <b className="mono num is-ok">{pct(latest.summary.passPowK.rate)}</b>
              <span className="mono faint num">{latest.summary.passPowK.passedCases}/{latest.summary.passPowK.totalCases} 用例全通</span>
            </div>
            <div className="st-kpi">
              <span className="faint">平均综合分</span>
              <b className="mono num">{latest.summary.meanScore}</b>
              <span className="mono faint">recipe {latest.targetRecipeKey ?? '—'}</span>
            </div>
            <div className="st-kpi">
              <span className="faint">均值 Token / 耗时</span>
              <b className="mono num">{fmtTokens(latest.summary.avgTokensPerTrial)}</b>
              <span className="mono faint num">P95 {fmtDuration(latest.summary.latencyMs.p95)}</span>
            </div>
          </div>
          {latest.summary.byTag.length > 0 && (
            <div className="st-tags">
              {latest.summary.byTag.map((t) => (
                <span key={t.tag} className="st-tag-pill mono num">
                  #{t.tag} · Pass@1 {pct(t.passAt1)} · Pass^{latest.summary.passPowK.k} {pct(t.passPowK)}
                </span>
              ))}
            </div>
          )}
          <ParetoChart runs={current!.runs} selectedIds={new Set([baseId, candId])} />
        </section>
      )}

      {current!.runs.length > 0 && (
        <section className="card st-runs">
          <div className="st-sec-head">
            <h4>
              <GitCompareArrows /> 历史运行与基线 A/B 对比
            </h4>
            {current!.runs.length >= 2 && (
              <div className="st-compare-pick">
                <label className="faint">
                  基线
                  <select className="select input mono" value={baseId} onChange={(e) => setBaseId(e.target.value)}>
                    {current!.runs.map((r) => <option key={r.id} value={r.id}>{r.targetLabel}</option>)}
                  </select>
                </label>
                <label className="faint">
                  候选
                  <select className="select input mono" value={candId} onChange={(e) => setCandId(e.target.value)}>
                    {current!.runs.map((r) => <option key={r.id} value={r.id}>{r.targetLabel}</option>)}
                  </select>
                </label>
              </div>
            )}
          </div>

          {diff && !busyDiff && (
            <div className={`st-diff is-${diff.verdict}`}>
              <b>{diff.candidateLabel} vs {diff.baselineLabel}：{diff.verdict === 'better' ? '更好' : diff.verdict === 'worse' ? '退化' : diff.verdict === 'same' ? '持平' : '暂不结论'}</b>
              <span className="mono num">胜/负/平 {diff.wins}/{diff.losses}/{diff.ties}</span>
              <span className="mono num">ΔPass@1 {signPct(diff.passAt1Delta)}</span>
              <span className="mono num">ΔPass^k {signPct(diff.passPowKDelta)}</span>
              <span className="mono num">Token {signRatio(diff.tokenDeltaRatio)}</span>
              <span className="mono num">耗时 {signRatio(diff.latencyDeltaRatio)}</span>
              {diff.regressions.length > 0 && <span className="sc-bad">回归 {diff.regressions.length} 题：{diff.regressions.map((r) => r.caseId).join(', ')}</span>}
            </div>
          )}

          <div className="sc-wrap">
            <table className="table st-table">
              <thead>
                <tr>
                  <th>版本 / 配置</th>
                  <th>配方指纹</th>
                  <th className="r">Pass@1</th>
                  <th className="r">Pass^k</th>
                  <th className="r">均值 Token</th>
                  <th className="r">P95 耗时</th>
                  <th className="r">运行时间</th>
                </tr>
              </thead>
              <tbody>
                {current!.runs.map((r) => (
                  <tr key={r.id} className={r.id === candId ? 'is-cand' : r.id === baseId ? 'is-base' : undefined}>
                    <td><b>{r.targetLabel}</b></td>
                    <td className="mono faint">{r.targetRecipeKey ?? '—'}</td>
                    <td className="r mono num">{pct(r.summary.passAt1.rate)}</td>
                    <td className="r mono num"><b>{pct(r.summary.passPowK.rate)}</b></td>
                    <td className="r mono num">{fmtTokens(r.summary.avgTokensPerTrial)}</td>
                    <td className="r mono num">{fmtDuration(r.summary.latencyMs.p95)}</td>
                    <td className="r faint">{fmtRelative(r.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  )
}
