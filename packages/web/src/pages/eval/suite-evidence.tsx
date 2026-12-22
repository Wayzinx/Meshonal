import type { EvalSuiteComparison, EvalSuiteRun } from '@meshonal/core'
import { fmtDuration, fmtTokens } from '../../lib/format'

const pct = (v: number) => `${(v * 100).toFixed(1)}%`
const signPct = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}pp`
const signRatio = (v?: number) => (v === undefined ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)}%`)

export function executionModeLabel(mode?: string): string {
  if (mode === 'offline') return '离线执行 · 仅验证本地规则'
  if (mode === 'live') return '在线执行'
  if (mode === 'simulated') return '包含模拟执行 · 仅验证运行流程'
  return '执行模式未知 · 请重跑后再对比'
}

export function SuiteEvidence({ run }: { run: EvalSuiteRun }) {
  const { passAt1, passPowK, totalTrials, passedTrials, failedTrials, insufficientTrials, meanScore } = run.summary
  const valid = passAt1.n
  const content = run.cases.filter(c => c.checksContent && c.scope === 'output')
  const inputs = new Set(content.map(c => c.inputHash).filter(Boolean)).size
  const gate = run.gate
  const processOnly = run.cases.filter((c) => c.scope === 'trajectory').length
  return (
    <div className="st-evidence">
      <div className="st-evidence-head">
        <strong>{valid ? `全部 ${totalTrials} 次试跑中，${passedTrials} 次通过` : '没有有效试跑，暂时无法判断'}</strong>
        <span className="num">有效 {valid}/{totalTrials} · 失败 {failedTrials} · <span className={insufficientTrials ? 'sc-warn' : undefined}>证据不足 {insufficientTrials}</span></span>
      </div>
      <p className="st-hint">{executionModeLabel(run.snapshot?.executionMode)}</p>
      {gate ? (
        <div className="st-expect">
          <strong className={gate.passed ? undefined : 'sc-warn'}>{gate.passed ? '输出回归门禁通过' : '输出回归门禁未通过'}</strong>
          <span className="st-hint">连续通过率下限 {pct(gate.minPassPowK)} · {gate.baselineRunId ? `允许回归 ${gate.maxRegressionCases} 条 · 基线 ${gate.baselineRunId}` : '首轮按绝对门槛检查'}</span>
          {[...gate.warnings, ...gate.notes].map(reason => <p className="st-hint" key={reason}>{reason}</p>)}
        </div>
      ) : <p className="st-hint">本报告没有输出回归门禁记录。</p>}
      {inputs > 0 && <p className="st-hint">输出内容检查覆盖 {inputs} 个不同的输入，{content.filter(c => c.allPassed).length}/{content.length} 条内容用例连续通过。{!gate && inputs < 3 && '样本较少，结论仅适用于这些用例。'}</p>}
      {insufficientTrials > 0 && <p className="st-hint">证据不足的试跑不计入 Pass@1，也不算连续通过。请在明细中查看执行错误或缺少的检查条件。</p>}
      {processOnly > 0 && <p className="st-hint sc-warn">{processOnly} 条用例仅检查执行过程，无法据此判断输出内容是否正确。</p>}
      <div className="st-kpis">
        <div className="st-kpi">
          <span>通过 / 有效试跑 · Pass@1</span>
          <b className="num">{valid ? pct(passAt1.rate) : '—'}</b>
          {valid > 0 && <span className="num">{passedTrials}/{valid} 有效试跑通过</span>}
          {valid > 0 && <span className="num">Wilson 95% 区间 {pct(passAt1.low)}–{pct(passAt1.high)}</span>}
        </div>
        <div className="st-kpi">
          <span>连续通过 · Pass^{passPowK.k}</span>
          <b className="num">{valid ? pct(passPowK.rate) : '—'}</b>
          {valid > 0 && <span className="num">{passPowK.passedCases}/{passPowK.totalCases} 条用例全部通过</span>}
        </div>
        <div className="st-kpi">
          <span>平均综合分</span>
          <b className="num">{valid ? meanScore : '—'}</b>
          <span className="mono">配方 {run.targetRecipeKey ?? '—'}</span>
        </div>
        <div className="st-kpi">
          <span>平均 Token</span>
          <b className="num">{fmtTokens(run.summary.avgTokensPerTrial)}</b>
          <span className="num">P95 耗时 {fmtDuration(run.summary.latencyMs.p95)}</span>
        </div>
      </div>
    </div>
  )
}

// 老报告可能缺少标签分母。缺证时从该标签的用例统计还原，避免把无有效样本显示成 0%。
export function SuiteTags({ run }: { run: EvalSuiteRun }) {
  if (!run.summary.byTag.length || !run.summary.passAt1.n) return null
  return (
    <div className="st-tags">
      {run.summary.byTag.map((t) => {
        const rows = run.cases.filter((c) => c.tags.includes(t.tag))
        const valid = rows.reduce((n, c) => n + c.pass + c.fail, 0)
        const missing = rows.reduce((n, c) => n + c.insufficient, 0)
        return (
          <span key={t.tag} className="st-tag-pill num">
            #{t.tag} · {valid ? `Pass@1 ${pct(t.passAt1)} · Pass^${run.summary.passPowK.k} ${pct(t.passPowK)}` : '暂无有效试跑'}
            {missing > 0 && ` · 缺证 ${missing}`}
          </span>
        )
      })}
    </div>
  )
}

/** 历史服务可能仍返回胜负，前端也用冻结快照核对一次。 */
export function comparisonBlocker(base: EvalSuiteRun, candidate: EvalSuiteRun): string | undefined {
  if (base.suiteId !== candidate.suiteId || base.kind !== candidate.kind) return '套件或评测对象不同'
  if (!base.summary.passAt1.n || !candidate.summary.passAt1.n) return '至少有一轮没有有效试跑'
  if (!base.snapshot || !candidate.snapshot) return '历史运行缺少题集或评分规则快照'
  const differences: string[] = []
  if (!['live', 'offline', 'simulated'].includes(base.snapshot.executionMode ?? '') || base.snapshot.executionMode !== candidate.snapshot.executionMode) differences.push('运行模式')
  if (!base.snapshot.casesHash || base.snapshot.casesHash !== candidate.snapshot.casesHash) differences.push('题集')
  if (!base.snapshot.graderHash || base.snapshot.graderHash !== candidate.snapshot.graderHash || base.snapshot.judgeModel !== candidate.snapshot.judgeModel) differences.push('评分规则或评委')
  if (base.repeats !== candidate.repeats) differences.push(`重复次数（${base.repeats} 与 ${candidate.repeats}）`)
  if (differences.length) return `${differences.join('、')}不一致或未记录`
  if (base.summary.insufficientTrials || candidate.summary.insufficientTrials) return '试跑中存在证据不足的记录'
}

export function SuiteComparison({ diff, blocked }: { diff?: EvalSuiteComparison; blocked?: string }) {
  const reason = diff?.incomparableReason || blocked
  if (reason || diff?.verdict === 'inconclusive') {
    return (
      <div className="st-diff" role="status">
        <b>{reason ? '两轮不可比' : '暂时无法判断'}</b>
        <span>{reason || (diff && (diff.distinctInputs ?? diff.sharedCases) < 3 ? `仅覆盖 ${diff.distinctInputs ?? diff.sharedCases} 个不同的输入，无法判断整体趋势。` : '当前结果不足以判断变化方向。')}</span>
        {!reason && !!diff?.regressions.length && <span className="sc-bad">回归 {diff.regressions.length} 题 · {diff.regressions.map(r => r.caseId).join(', ')}</span>}
        {reason && <span>请统一题集、评分规则、运行模式和重复次数，补齐证据后重跑。</span>}
      </div>
    )
  }
  if (!diff) return null
  return (
    <div className={`st-diff is-${diff.verdict}`} role="status">
      {diff.executionMode && diff.executionMode !== 'live' && <span>{executionModeLabel(diff.executionMode)}</span>}
      <b>{diff.candidateLabel} 对比 {diff.baselineLabel} · {diff.verdict === 'better' ? '更好' : diff.verdict === 'worse' ? '退化' : '持平'}</b>
      <span className="mono num">胜/负/平 {diff.wins}/{diff.losses}/{diff.ties}</span>
      <span className="mono num">ΔPass@1 {signPct(diff.passAt1Delta)}</span>
      <span className="mono num">ΔPass^k {signPct(diff.passPowKDelta)}</span>
      <span className="mono num">Token {signRatio(diff.tokenDeltaRatio)}</span>
      <span className="mono num">耗时 {signRatio(diff.latencyDeltaRatio)}</span>
      {diff.regressions.length > 0 && <span className="sc-bad">回归 {diff.regressions.length} 题 · {diff.regressions.map((r) => r.caseId).join(', ')}</span>}
    </div>
  )
}
