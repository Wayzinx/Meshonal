export interface JudgeCalibrationSample {
  id: string
  /** dev 用于调优评判标准；holdout 留出集只用于验收，避免过拟合熟题。 */
  split: 'dev' | 'holdout'
  humanOutcome: 'pass' | 'fail'
  judgeOutcome: 'pass' | 'fail' | 'insufficient'
  note?: string
}

export interface JudgeCalibrationMetrics {
  n: number
  decisive: number
  insufficient: number
  insufficientRate: number
  /** 人=pass 且 裁判=pass */
  tp: number
  /** 人=fail 且 裁判=fail */
  tn: number
  /** 误放行（最危险）：人=fail 但 裁判=pass */
  fp: number
  /** 误杀：人=pass 但 裁判=fail */
  fn: number
  accuracy: number
  precision: number
  recall: number
  f1: number
  /** 误放行率：在人工判失败的样本里，被裁判错误放行的比例。 */
  falseAcceptRate: number
  /** 误杀率：在人工判通过的样本里，被裁判错误判失败的比例。 */
  falseRejectRate: number
  /** 剔除随机一致后的 Cohen's Kappa（>= 0.70 视为可用）。 */
  cohensKappa: number
}

export interface JudgeCalibrationThresholds {
  minHoldoutSamples?: number
  maxFalseAcceptRate?: number
  minKappa?: number
  maxInsufficientRate?: number
}

export interface JudgeCalibrationReport {
  judgeModel?: string
  graderConfigHash?: string
  overall: JudgeCalibrationMetrics
  dev: JudgeCalibrationMetrics
  holdout: JudgeCalibrationMetrics
  ready: boolean
  warnings: string[]
}

function computeMetrics(samples: JudgeCalibrationSample[]): JudgeCalibrationMetrics {
  const n = samples.length
  const insufficient = samples.filter((s) => s.judgeOutcome === 'insufficient').length
  const decisiveSamples = samples.filter((s) => s.judgeOutcome !== 'insufficient')
  const decisive = decisiveSamples.length
  let tp = 0, tn = 0, fp = 0, fn = 0
  for (const s of decisiveSamples) {
    if (s.humanOutcome === 'pass' && s.judgeOutcome === 'pass') tp++
    else if (s.humanOutcome === 'fail' && s.judgeOutcome === 'fail') tn++
    else if (s.humanOutcome === 'fail' && s.judgeOutcome === 'pass') fp++
    else fn++
  }
  const accuracy = decisive ? (tp + tn) / decisive : 0
  const precision = tp + fp ? tp / (tp + fp) : 0
  const recall = tp + fn ? tp / (tp + fn) : 0
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
  const falseAcceptRate = fp + tn ? fp / (fp + tn) : 0
  const falseRejectRate = fn + tp ? fn / (fn + tp) : 0

  let cohensKappa = 0
  if (decisive > 0) {
    const pHumanPass = (tp + fn) / decisive
    const pJudgePass = (tp + fp) / decisive
    const pe = pHumanPass * pJudgePass + (1 - pHumanPass) * (1 - pJudgePass)
    cohensKappa = pe >= 1 - 1e-12 ? (accuracy >= 1 - 1e-12 ? 1 : 0) : (accuracy - pe) / (1 - pe)
  }

  return {
    n,
    decisive,
    insufficient,
    insufficientRate: n ? insufficient / n : 0,
    tp,
    tn,
    fp,
    fn,
    accuracy,
    precision,
    recall,
    f1,
    falseAcceptRate,
    falseRejectRate,
    cohensKappa,
  }
}

/** 评委校准（Meta-Eval）：用人工标注的 dev + holdout 样本检验评分器自身是否可信。 */
export function evaluateJudgeCalibration(
  samples: JudgeCalibrationSample[],
  options: { judgeModel?: string; graderConfigHash?: string; thresholds?: JudgeCalibrationThresholds } = {},
): JudgeCalibrationReport {
  const thresholds: Required<JudgeCalibrationThresholds> = {
    minHoldoutSamples: options.thresholds?.minHoldoutSamples ?? 10,
    maxFalseAcceptRate: options.thresholds?.maxFalseAcceptRate ?? 0.1,
    minKappa: options.thresholds?.minKappa ?? 0.7,
    maxInsufficientRate: options.thresholds?.maxInsufficientRate ?? 0.1,
  }
  const overall = computeMetrics(samples)
  const dev = computeMetrics(samples.filter((s) => s.split === 'dev'))
  const holdout = computeMetrics(samples.filter((s) => s.split === 'holdout'))

  const warnings: string[] = []
  if (holdout.n < thresholds.minHoldoutSamples) {
    warnings.push(`留出集样本数 ${holdout.n} 低于建议下限 ${thresholds.minHoldoutSamples}，尚不足以证明评分器未过拟合`)
  }
  if (holdout.tp + holdout.fn === 0 || holdout.tn + holdout.fp === 0) {
    warnings.push('留出集必须同时包含可判定的人工通过和失败样本，才能检验误杀与误放行')
  }
  const checkTarget = holdout.n > 0 ? holdout : overall
  if (checkTarget.falseAcceptRate > thresholds.maxFalseAcceptRate + 1e-12) {
    warnings.push(`误放行率 ${(checkTarget.falseAcceptRate * 100).toFixed(1)}% 高于门槛 ${(thresholds.maxFalseAcceptRate * 100).toFixed(1)}%（把错判成对风险过高）`)
  }
  if (checkTarget.cohensKappa < thresholds.minKappa - 1e-12) {
    warnings.push(`一致性 Kappa=${checkTarget.cohensKappa.toFixed(2)} 低于门槛 ${thresholds.minKappa.toFixed(2)}`)
  }
  if (checkTarget.insufficientRate > thresholds.maxInsufficientRate + 1e-12) {
    warnings.push(`证据不足率 ${(checkTarget.insufficientRate * 100).toFixed(1)}% 高于门槛 ${(thresholds.maxInsufficientRate * 100).toFixed(1)}%`)
  }

  return {
    judgeModel: options.judgeModel,
    graderConfigHash: options.graderConfigHash,
    overall,
    dev,
    holdout,
    ready: warnings.length === 0,
    warnings,
  }
}
