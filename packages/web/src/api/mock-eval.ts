import type { EvalCase, EvalSuiteRun, JudgeCalibrationReport } from '@meshonal/core'
import type { DataSource, EvalSuiteOverview } from './source'
import { RevisionConflictError } from './source-m5'
import { createMockDefects } from './mock-defects'
import { seedRegressionCases } from './mock-defects'
import { mockScorecards, scorecardNodeOf, type ScorecardAdjust } from './mock-eval-scorecards'
import { compare, outputOf, seedCases, seedRuns, startRun, targetKey } from './mock-eval-runs'
import { seedReportRuns, seedSamples } from './mock-eval-samples'

export { mockRecipe } from './mock-eval-scorecards'

type EvalApi = Pick<
  DataSource,
  | 'scorecards' | 'evalCases' | 'collectEvalCases' | 'evalRuns' | 'evalRun' | 'startEvalRun' | 'evalOutput' | 'defects' | 'reportDefect' | 'attributeDefect' | 'confirmDefect'
  | 'observations' | 'updateDefect' | 'mergeSuggestions' | 'decideMerge' | 'decideMiss' | 'createEvalSample' | 'retireEvalSample'
  | 'evalSuites' | 'compareEvalSuites' | 'exportTraceToSuiteCase' | 'calibrateEvalJudge'
>

function mockSuiteRun(input: {
  id: string; suiteId: string; suiteTitle: string; kind: EvalSuiteRun['kind']; targetLabel: string; recipeKey: string
  startedAt: string; passAt1: number; passPowK: number; score: number; avgTokens: number; avgMs: number; casesPassed: number; totalCases: number
}): EvalSuiteRun {
  const k = 3, totalTrials = input.totalCases * k, passedTrials = Math.round(totalTrials * input.passAt1)
  return {
    id: input.id, suiteId: input.suiteId, suiteTitle: input.suiteTitle, kind: input.kind,
    targetLabel: input.targetLabel, targetRecipeKey: input.recipeKey, repeats: k,
    startedAt: input.startedAt, endedAt: input.startedAt,
    snapshot: { casesHash: 'a91c4e02f3b81209', targetRecipeKey: input.recipeKey, graderHash: 'd84b019c7a62e410' },
    summary: {
      totalCases: input.totalCases, totalTrials, passedTrials, failedTrials: totalTrials - passedTrials, insufficientTrials: 0,
      passAt1: { rate: input.passAt1, low: Math.max(0, input.passAt1 - 0.09), high: Math.min(1, input.passAt1 + 0.06), n: totalTrials },
      passPowK: { rate: input.passPowK, passedCases: input.casesPassed, totalCases: input.totalCases, k },
      meanScore: input.score,
      totalUsage: { inputTokens: Math.round(input.avgTokens * totalTrials * 0.75), outputTokens: Math.round(input.avgTokens * totalTrials * 0.25) },
      avgTokensPerTrial: input.avgTokens,
      latencyMs: { avg: input.avgMs, p50: Math.round(input.avgMs * 0.9), p95: Math.round(input.avgMs * 1.45) },
      byTag: [
        { tag: 'p0', cases: Math.ceil(input.totalCases * 0.6), passAt1: Math.min(1, input.passAt1 + 0.05), passPowK: Math.min(1, input.passPowK + 0.06), meanScore: Math.min(100, input.score + 3) },
        { tag: 'edge', cases: Math.floor(input.totalCases * 0.4), passAt1: Math.max(0, input.passAt1 - 0.08), passPowK: Math.max(0, input.passPowK - 0.1), meanScore: Math.max(0, input.score - 6) },
      ],
    },
    cases: Array.from({ length: input.totalCases }, (_, idx) => {
      const ok = idx < input.casesPassed
      return {
        caseId: `${input.suiteId}-c${idx + 1}`, title: `基准用例 #${idx + 1}`, difficulty: idx < 3 ? 'P0' : 'edge', tags: idx < 3 ? ['p0'] : ['edge'],
        pass: ok ? k : k - 1, fail: ok ? 0 : 1, insufficient: 0, repeats: k, allPassed: ok,
        meanScore: ok ? 96 : 64, avgDurationMs: input.avgMs, totalUsage: { inputTokens: Math.round(input.avgTokens * k * 0.75), outputTokens: Math.round(input.avgTokens * k * 0.25) },
        graderConfigHash: 'd84b019c7a62e410',
      }
    }),
    trials: [],
  }
}

/**
 * 评测与归因的演示数据（docs/dev/m3-eval.md「m3-web-eval」）。
 * 成绩单见 mock-eval-scorecards.ts，用例与运行见 mock-eval-runs.ts，缺陷见 mock-defects.ts。
 * seeded 为 false（空空间）时全部为空。
 */
export function createMockEval(seeded: boolean, latestRunOf: (reqId: string) => string | undefined): EvalApi {
  const clone = <T,>(v: T): T => structuredClone(v)
  const delay = <T,>(v: T, ms = 110): Promise<T> => new Promise((r) => setTimeout(() => r(clone(v)), ms))
  const fail = (msg: string) => Promise.reject(new Error(msg))
  const later = (e: Error) => new Promise<never>((_, rej) => setTimeout(() => rej(e), 260))
  const cases = seeded ? [...seedCases(), ...seedRegressionCases(), ...seedSamples()] : []
  const runs = seeded ? [...seedReportRuns(cases.filter((c) => c.sample), (r) => compare(r, cases)), ...seedRuns(cases)] : []
  const suites: EvalSuiteOverview[] = seeded ? [
    (() => {
      const wfRuns = [
        mockSuiteRun({ id: 'suite-mini-v4', suiteId: 'mini-delivery', suiteTitle: '端到端迷你交付基准集', kind: 'workflow', targetLabel: 'sonnet-4 + skill-v2', recipeKey: 'r4a82c01d9e3f102', startedAt: '2026-11-25T10:20:00.000Z', passAt1: 0.94, passPowK: 0.88, score: 93, avgTokens: 18500, avgMs: 42000, casesPassed: 7, totalCases: 8 }),
        mockSuiteRun({ id: 'suite-mini-v3', suiteId: 'mini-delivery', suiteTitle: '端到端迷你交付基准集', kind: 'workflow', targetLabel: 'opus-4 + skill-v2', recipeKey: 'r3f91b44c0a21e77', startedAt: '2026-11-24T16:10:00.000Z', passAt1: 0.96, passPowK: 0.92, score: 95, avgTokens: 34200, avgMs: 71000, casesPassed: 8, totalCases: 8 }),
        mockSuiteRun({ id: 'suite-mini-v2', suiteId: 'mini-delivery', suiteTitle: '端到端迷你交付基准集', kind: 'workflow', targetLabel: 'gpt-4.1-mini + skill-v2', recipeKey: 'r2c18a90e7b11c05', startedAt: '2026-11-23T14:00:00.000Z', passAt1: 0.83, passPowK: 0.75, score: 82, avgTokens: 11200, avgMs: 24000, casesPassed: 6, totalCases: 8 }),
        mockSuiteRun({ id: 'suite-mini-v1', suiteId: 'mini-delivery', suiteTitle: '端到端迷你交付基准集', kind: 'workflow', targetLabel: 'sonnet-4 (无 skill 基线)', recipeKey: 'r1b02f11a44d8091', startedAt: '2026-11-21T09:30:00.000Z', passAt1: 0.79, passPowK: 0.63, score: 78, avgTokens: 21400, avgMs: 49000, casesPassed: 5, totalCases: 8 }),
      ]
      return { suiteId: 'mini-delivery', suiteTitle: '端到端迷你交付基准集', kind: 'workflow' as const, caseCount: 8, runCount: wfRuns.length, latestRun: wfRuns[0], runs: wfRuns }
    })(),
    (() => {
      const stRuns = [
        mockSuiteRun({ id: 'suite-steward-v2', suiteId: 'steward-live', suiteTitle: '管家真实模型基准集', kind: 'steward', targetLabel: 'native/gpt-4.1', recipeKey: 's2e89d11a0c3b712', startedAt: '2026-11-25T14:00:00.000Z', passAt1: 0.96, passPowK: 0.88, score: 94, avgTokens: 4100, avgMs: 6200, casesPassed: 7, totalCases: 8 }),
        mockSuiteRun({ id: 'suite-steward-v1', suiteId: 'steward-live', suiteTitle: '管家真实模型基准集', kind: 'steward', targetLabel: 'native/gpt-4o-mini', recipeKey: 's1a04c92b7e51d20', startedAt: '2026-11-22T11:00:00.000Z', passAt1: 0.83, passPowK: 0.63, score: 81, avgTokens: 3200, avgMs: 4100, casesPassed: 5, totalCases: 8 }),
      ]
      return { suiteId: 'steward-live', suiteTitle: '管家真实模型基准集', kind: 'steward' as const, caseCount: 8, runCount: stRuns.length, latestRun: stRuns[0], runs: stRuns }
    })(),
  ] : []
  const defects = createMockDefects(seeded)
  const adj: ScorecardAdjust = { escapes: new Map(), missed: new Map() }
  const bump = (m: Map<string, number>, node?: string) => {
    const k = node && scorecardNodeOf(node)
    if (k) m.set(k, (m.get(k) ?? 0) + 1)
  }

  return {
    scorecards: (by, workflowId) => delay(seeded && (!workflowId || workflowId === 'sdlc') ? mockScorecards(by, adj) : [], 140),
    // 与后端同口径：默认不含已退役样本
    evalCases: (target, opts) => delay(cases.filter((c) => (!target || targetKey(c.target) === target) && (opts?.retired || !c.sample?.retiredAt)), 90),
    collectEvalCases(body) {
      // 演示：已确认缺陷的回归用例在确认时就已生成，这里只补一条历史用例
      // 不给目标时真实接口收集全部目标；演示只补到第一个已有用例的目标上
      const t = body.target ?? cases[0]?.target
      if (!t) return delay({ added: [] as string[] }, 300)
      const id = `EC-col-${String(cases.length + 1).padStart(3, '0')}`
      cases.push({ ...clone(cases.find((c) => targetKey(c.target) === targetKey(t)) ?? cases[0]!), id, target: t, title: '收集：评审打回后通过的版本', source: { kind: 'history' }, createdAt: new Date().toISOString() })
      return delay({ added: [id] }, 300)
    },
    evalRuns: () => delay(runs.map((r) => ({ ...r, results: [] })), 100),
    evalRun(id) {
      const r = runs.find((x) => x.id === id)
      if (!r) return fail(`评测运行 ${id} 不存在`)
      if (r.status === 'done' && !r.comparison && !r.report) r.comparison = compare(r, cases)
      return delay(r, 90)
    },
    startEvalRun(body) {
      const r = startRun(runs, cases, body)
      return typeof r === 'string' ? fail(r) : delay(r, 200)
    },
    evalOutput(runId, caseId, variant) {
      const r = runs.find((x) => x.id === runId)
      return r ? delay(outputOf(r, caseId, variant), 120) : fail(`评测运行 ${runId} 不存在`)
    },
    defects: (reqId) => delay(defects.list(reqId), 100),
    reportDefect(reqId, body) {
      const d = defects.report(reqId, body)
      return typeof d === 'string' ? fail(d) : delay(d, 180)
    },
    attributeDefect(reqId, id) {
      const d = defects.attribute(reqId, id, latestRunOf(reqId))
      return typeof d === 'string' ? fail(d) : delay(d, 160)
    },
    confirmDefect(reqId, id, body) {
      const r = defects.confirm(reqId, id, body)
      if (typeof r === 'string') return fail(r)
      const a = r.defect.attribution!
      bump(adj.escapes, a.introducedAt.nodeId)
      for (const m of a.missedBy) bump(adj.missed, m.nodeId)
      for (const c of r.cases) if (!cases.some((x) => x.id === c.id)) cases.push(c)
      return delay(r.defect, 220)
    },
    // M5 缺陷两层、合并建议、逐检查点改判与样本（docs/design/21 §4、§6）
    observations: (reqId, opts) => delay(defects.observations(reqId, opts), 90),
    updateDefect(reqId, id, body) {
      const r = defects.update(reqId, id, body)
      return typeof r === 'string' ? fail(r) : 'conflict' in r ? later(new RevisionConflictError(r.conflict)) : delay(r, 180)
    },
    mergeSuggestions: (reqId) => delay(defects.mergeSuggestions(reqId), 90),
    decideMerge(reqId, sid, body) {
      const r = defects.decideMerge(reqId, sid, body)
      return typeof r === 'string' ? fail(r) : delay(r, 180)
    },
    decideMiss(reqId, id, checkpointId, body) {
      const r = defects.decideMiss(reqId, id, checkpointId, body)
      return typeof r === 'string' ? fail(r) : 'conflict' in r ? later(new RevisionConflictError(r.conflict)) : delay(r, 180)
    },
    createEvalSample(body) {
      if (!body.reason.trim()) return fail('需要写原因')
      const [runId, nodeId] = body.checkpointId.split(':')
      if (!runId || !nodeId) return fail(`检查点 ${body.checkpointId} 不存在`)
      if (body.kind === 'must_catch') {
        const d = body.defectId ? defects.find(body.defectId) : undefined
        const a = d?.attribution?.checkpoints?.find((x) => x.checkpointId === body.checkpointId)
        if (!d || !a) return fail('must_catch 样本要从缺陷的检查点结论生成')
        const all5 = (['existed', 'materialProvided', 'inDuty', 'executed', 'notRaised'] as const).every((k) => a.conditions[k] === true)
        if (d.validity !== 'valid' || a.verdict !== 'should_have_caught' || a.by !== 'human' || !a.confirmed || !all5) return fail('缺少人确认的漏检五条件；请先确认归因')
        if (body.baseRevision !== undefined && body.baseRevision !== (d.revision ?? 1)) return later(new RevisionConflictError(`${d.id} 刚被别人改过，请载入最新后再生成`))
      }
      if (cases.some((c) => c.sample?.checkpointId === body.checkpointId && c.sample.kind === body.kind && !c.sample.retiredAt)) return fail('这个检查点已经有同类样本了')
      const subject = body.checkpointId.split(':').at(-1) ?? 'reviewer'
      const c: EvalCase = {
        id: `S-${String(cases.filter((x) => x.sample).length + 1).padStart(3, '0')}`,
        // 与后端同口径：目标是检查点所在节点，标题取缺陷标题或"无缺陷评审"
        target: { kind: 'node', workflowId: 'sdlc', nodeId },
        title: body.kind === 'must_catch' ? (body.defectId && defects.find(body.defectId)?.title) || body.expectIssue || nodeId : `无缺陷评审：${subject}`,
        source: { kind: body.kind === 'must_catch' ? 'defect' : 'manual', runId, nodeId, defectId: body.defectId },
        node: { id: nodeId, kind: 'review', title: nodeId, needs: [] },
        inputs: [],
        grading: body.kind === 'must_catch' ? { mustFind: [body.expectIssue ?? ''] } : { checks: ['不提出 blocker / major'] },
        createdAt: new Date().toISOString(),
        sample: { kind: body.kind, checkpointId: body.checkpointId, snapshot: `snapshots/${runId}/${nodeId.replace(/\//g, '-')}-${subject}`, expectIssue: body.expectIssue },
      }
      cases.push(c)
      return delay(c, 220)
    },
    retireEvalSample(caseId, reason) {
      const c = cases.find((x) => x.id === caseId)
      if (!c?.sample) return fail(`样本 ${caseId} 不存在`)
      if (!reason.trim()) return fail('退役需要写原因')
      if (c.sample.retiredAt) return fail('已经退役了')
      c.sample.retiredAt = new Date().toISOString()
      return delay(c, 160)
    },
    evalSuites: () => delay(suites, 90),
    compareEvalSuites({ suiteId, baselineRunId, candidateRunId }) {
      const suite = suites.find((s) => s.suiteId === suiteId)
      const base = suite?.runs.find((r) => r.id === baselineRunId)
      const cand = suite?.runs.find((r) => r.id === candidateRunId)
      if (!base || !cand) return fail('基线或候选运行不存在')
      let wins = 0, losses = 0, ties = 0
      const regressions: Array<{ caseId: string; title: string; baselinePass: number; candidatePass: number; repeats: number }> = []
      const improvements: Array<{ caseId: string; title: string; baselinePass: number; candidatePass: number; repeats: number }> = []
      for (const c of cand.cases) {
        const b = base.cases.find((x) => x.caseId === c.caseId)
        if (!b) continue
        if (b.allPassed && !c.allPassed) regressions.push({ caseId: c.caseId, title: c.title, baselinePass: b.pass, candidatePass: c.pass, repeats: c.repeats })
        else if (!b.allPassed && c.allPassed) improvements.push({ caseId: c.caseId, title: c.title, baselinePass: b.pass, candidatePass: c.pass, repeats: c.repeats })
        const d = (c.pass / c.repeats) - (b.pass / b.repeats)
        if (d > 1e-6) wins++
        else if (d < -1e-6) losses++
        else ties++
      }
      return delay({
        baselineRunId, candidateRunId, baselineLabel: base.targetLabel, candidateLabel: cand.targetLabel,
        sharedCases: wins + losses + ties, wins, losses, ties,
        passAt1Delta: cand.summary.passAt1.rate - base.summary.passAt1.rate,
        passPowKDelta: cand.summary.passPowK.rate - base.summary.passPowK.rate,
        meanScoreDelta: cand.summary.meanScore - base.summary.meanScore,
        tokenDeltaRatio: base.summary.avgTokensPerTrial ? (cand.summary.avgTokensPerTrial - base.summary.avgTokensPerTrial) / base.summary.avgTokensPerTrial : undefined,
        latencyDeltaRatio: base.summary.latencyMs.avg ? (cand.summary.latencyMs.avg - base.summary.latencyMs.avg) / base.summary.latencyMs.avg : undefined,
        regressions, improvements,
        verdict: losses > wins ? 'worse' : wins > losses && !regressions.length ? 'better' : wins === losses ? 'same' : 'inconclusive',
      }, 120)
    },
    exportTraceToSuiteCase({ runId, suiteId = 'workflow-regressions', title, note }) {
      const evalCase = {
        id: `reg-${runId.slice(-8)}`,
        title: title?.trim() || `回归：${runId}`,
        difficulty: 'P0' as const,
        tags: ['workflow', 'regression'],
        input: { runId },
        grader: { trajectory: [{ kind: 'no_bottlenecks' as const, kinds: ['hollow_execution', 'guard_violation', 'repeated_failure'] }] },
        source: { kind: 'trace' as const, traceId: runId, note },
      }
      const existing = suites.find((s) => s.suiteId === suiteId)
      if (existing) existing.caseCount++
      else suites.push({ suiteId, suiteTitle: suiteId, kind: 'workflow', caseCount: 1, runCount: 0, runs: [] })
      return delay({ suiteId, evalCase }, 150)
    },
    calibrateEvalJudge({ samples, judgeModel }): Promise<JudgeCalibrationReport> {
      const calc = (rows: typeof samples) => {
        const dec = rows.filter((s) => s.judgeOutcome !== 'insufficient')
        const tp = dec.filter((s) => s.humanOutcome === 'pass' && s.judgeOutcome === 'pass').length
        const tn = dec.filter((s) => s.humanOutcome === 'fail' && s.judgeOutcome === 'fail').length
        const fp = dec.filter((s) => s.humanOutcome === 'fail' && s.judgeOutcome === 'pass').length
        const fn = dec.filter((s) => s.humanOutcome === 'pass' && s.judgeOutcome === 'fail').length
        const acc = dec.length ? (tp + tn) / dec.length : 0
        const prec = tp + fp ? tp / (tp + fp) : 0
        const rec = tp + fn ? tp / (tp + fn) : 0
        const pe = dec.length ? ((tp + fn) / dec.length) * ((tp + fp) / dec.length) + ((tn + fp) / dec.length) * ((tn + fn) / dec.length) : 0
        return {
          n: rows.length, decisive: dec.length, insufficient: rows.length - dec.length, insufficientRate: rows.length ? (rows.length - dec.length) / rows.length : 0,
          tp, tn, fp, fn, accuracy: acc, precision: prec, recall: rec, f1: prec + rec ? (2 * prec * rec) / (prec + rec) : 0,
          falseAcceptRate: fp + tn ? fp / (fp + tn) : 0, falseRejectRate: fn + tp ? fn / (fn + tp) : 0,
          cohensKappa: pe >= 1 - 1e-12 ? (acc >= 1 - 1e-12 ? 1 : 0) : (acc - pe) / (1 - pe),
        }
      }
      const overall = calc(samples), dev = calc(samples.filter((s) => s.split === 'dev')), holdout = calc(samples.filter((s) => s.split === 'holdout'))
      const warnings: string[] = []
      if (holdout.n < 10) warnings.push(`留出集样本数 ${holdout.n} 低于建议下限 10`)
      if (holdout.falseAcceptRate > 0.1) warnings.push(`误放行率 ${(holdout.falseAcceptRate * 100).toFixed(1)}% 高于门槛 10.0%`)
      if (holdout.cohensKappa < 0.7) warnings.push(`一致性 Kappa=${holdout.cohensKappa.toFixed(2)} 低于门槛 0.70`)
      return delay({ judgeModel, overall, dev, holdout, ready: warnings.length === 0, warnings }, 100)
    },
  }
}
