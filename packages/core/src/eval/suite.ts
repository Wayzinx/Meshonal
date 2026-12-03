import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Usage } from '../types.js'
import { addUsage } from '../insights/usage.js'
import { appendLine, isEnoent, writeFileAtomic } from '../store/fs-utils.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { wilson95 } from './statistics.js'
import type { AgentTrace } from './trace.js'
import { gradeOutput, graderConfigHash, type GradeOutcome, type GradeResult, type HybridGraderSpec, type RubricJudgeFn } from './graders.js'

export type EvalSuiteKind = 'steward' | 'lead' | 'skill' | 'node' | 'workflow'
export type EvalCaseDifficulty = 'P0' | 'P1' | 'edge' | 'adversarial'

export interface EvalSuiteCase {
  id: string
  title: string
  difficulty?: EvalCaseDifficulty
  tags?: string[]
  input: Record<string, unknown>
  grader: HybridGraderSpec
  reference?: unknown
  source?: { kind: 'manual' | 'trace' | 'defect' | 'synthetic'; traceId?: string; defectId?: string; note?: string }
  disabled?: boolean
}

export interface EvalSuiteBinding {
  kind: 'skill' | 'workflow' | 'role' | 'steward'
  /** skillName / workflowId / roleId / '*'（通配全部同类目标） */
  targetId: string
  /** 变更触发策略：advise（记录提示，一键跑）或 auto_run（保存后自动后台触发回归）。 */
  mode?: 'advise' | 'auto_run'
  /** 可选门禁下限：Pass^k 低于此值时标为门禁未通过。 */
  minPassPowK?: number
  /** 允许的最大回归题数（默认 0）。 */
  maxRegressionCases?: number
}

export interface EvalSuiteManifest {
  id: string
  title: string
  kind: EvalSuiteKind
  description?: string
  updatedAt?: string
  /** Web / 变更联动一键执行时的默认参数。 */
  config?: {
    skillName?: string
    skillMode?: 'with_vs_without' | 'version_compare'
    workflowId?: string
    role?: string
    targetId?: string
    repeats?: number
    concurrency?: number
    offline?: boolean
    allowLocalTemp?: boolean
  }
  /** 绑定到 Skill / Workflow / Role / Steward 变更的回归规则。 */
  bindings?: EvalSuiteBinding[]
}

export interface EvalSuiteDefinition {
  id: string
  title: string
  kind: EvalSuiteKind
  version?: string
  description?: string
  defaultRepeats?: number
  cases: EvalSuiteCase[]
}

export interface EvalSuiteExecutionResult {
  text?: string
  structured?: unknown
  trace: AgentTrace
  cwd?: string
  error?: string
}

export type EvalSuiteExecutor = (
  testCase: EvalSuiteCase,
  context: { runId: string; repeat: number },
) => Promise<EvalSuiteExecutionResult>

export interface EvalSuiteTrial {
  caseId: string
  repeat: number
  outcome: GradeOutcome
  score: number
  durationMs: number
  usage: Usage
  error?: string
  trace: AgentTrace
  grade: GradeResult
}

export interface EvalSuiteCaseSummary {
  caseId: string
  title: string
  difficulty?: EvalCaseDifficulty
  tags: string[]
  pass: number
  fail: number
  insufficient: number
  repeats: number
  /** 该用例所有重复次数是否全部通过（用于计算 Pass^k）。 */
  allPassed: boolean
  meanScore: number
  avgDurationMs: number
  totalUsage: Usage
  graderConfigHash: string
}

export interface EvalSuiteTagSummary {
  tag: string
  cases: number
  passAt1: number
  passPowK: number
  meanScore: number
}

export interface EvalSuiteRun {
  id: string
  suiteId: string
  suiteTitle: string
  kind: EvalSuiteKind
  targetLabel: string
  targetRecipeKey?: string
  judgeModel?: string
  repeats: number
  startedAt: string
  endedAt: string
  /** 双快照指纹：同时冻结用例集、被测配方与评分器配置版本。 */
  snapshot: {
    casesHash: string
    targetRecipeKey?: string
    graderHash: string
    judgeModel?: string
  }
  summary: {
    totalCases: number
    totalTrials: number
    passedTrials: number
    failedTrials: number
    insufficientTrials: number
    passAt1: { rate: number; low: number; high: number; n: number }
    /** Pass^k：同一用例连续 repeats 次全部通过的比例。 */
    passPowK: { rate: number; passedCases: number; totalCases: number; k: number }
    meanScore: number
    totalUsage: Usage
    avgTokensPerTrial: number
    latencyMs: { avg: number; p50: number; p95: number }
    byTag: EvalSuiteTagSummary[]
  }
  cases: EvalSuiteCaseSummary[]
  trials: EvalSuiteTrial[]
}

export interface EvalSuiteComparison {
  baselineRunId: string
  candidateRunId: string
  baselineLabel: string
  candidateLabel: string
  sharedCases: number
  wins: number
  losses: number
  ties: number
  passAt1Delta: number
  passPowKDelta: number
  meanScoreDelta: number
  tokenDeltaRatio?: number
  latencyDeltaRatio?: number
  regressions: Array<{ caseId: string; title: string; baselinePass: number; candidatePass: number; repeats: number }>
  improvements: Array<{ caseId: string; title: string; baselinePass: number; candidatePass: number; repeats: number }>
  verdict: 'better' | 'worse' | 'same' | 'inconclusive'
}

export interface RunEvalSuiteOptions {
  repeats?: number
  concurrency?: number
  tags?: string[]
  caseIds?: string[]
  targetLabel?: string
  targetRecipeKey?: string
  judge?: RubricJudgeFn
  judgeModel?: string
  outDir?: string
  onTrial?: (trial: EvalSuiteTrial, testCase: EvalSuiteCase) => void
}

const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0 })

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
}

/** 运行数据驱动基准套件，计算 Pass@1（Wilson 95%）与 Pass^k，并落盘双快照报告。 */
export async function runEvalSuite(
  suite: EvalSuiteDefinition,
  executor: EvalSuiteExecutor,
  options: RunEvalSuiteOptions = {},
): Promise<EvalSuiteRun> {
  const repeats = options.repeats ?? suite.defaultRepeats ?? 1
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error('repeats 必须为正整数')
  const concurrency = Math.max(1, options.concurrency ?? 1)
  const tagSet = options.tags?.length ? new Set(options.tags) : undefined
  const idSet = options.caseIds?.length ? new Set(options.caseIds) : undefined
  const activeCases = suite.cases.filter((c) => {
    if (c.disabled) return false
    if (idSet && !idSet.has(c.id)) return false
    if (tagSet && !(c.tags ?? []).some((t) => tagSet.has(t))) return false
    return true
  })
  if (!activeCases.length) throw new Error(`基准套件 ${suite.id} 没有可执行的用例`)

  const runId = `suite-${suite.id}-${randomUUID().slice(0, 8)}`
  const startedAt = new Date().toISOString()
  const queue: Array<{ testCase: EvalSuiteCase; repeat: number }> = []
  for (const testCase of activeCases) {
    for (let repeat = 0; repeat < repeats; repeat++) queue.push({ testCase, repeat })
  }

  const trials: EvalSuiteTrial[] = []
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const idx = cursor++
      if (idx >= queue.length) return
      const { testCase, repeat } = queue[idx]!
      const began = Date.now()
      let trial: EvalSuiteTrial
      try {
        const execResult = await executor(testCase, { runId, repeat })
        const grade = execResult.error
          ? {
              outcome: 'insufficient' as const,
              score: 0,
              graderConfigHash: graderConfigHash(testCase.grader, options.judgeModel),
              layers: {
                deterministic: { total: 0, passed: 0, failed: 0, insufficient: 0 },
                trajectory: { total: 0, passed: 0, failed: 0, insufficient: 0 },
                rubric: { total: 0, passed: 0, failed: 0, insufficient: 0 },
              },
              checks: [{ id: 'exec-error', layer: 'deterministic' as const, kind: 'execution', outcome: 'insufficient' as const, hard: true, score: 0, reason: execResult.error }],
              usage: emptyUsage(),
              durationMs: 0,
            }
          : await gradeOutput(
              {
                text: execResult.text,
                structured: execResult.structured,
                trace: execResult.trace,
                reference: testCase.reference,
                caseInput: testCase.input,
              },
              testCase.grader,
              { cwd: execResult.cwd, judge: options.judge, judgeModel: options.judgeModel },
            )
        const totalUsage = addUsage(execResult.trace.usage, grade.usage)
        const traceWithScores: AgentTrace = {
          ...execResult.trace,
          scores: [
            ...(execResult.trace.scores ?? []),
            { name: 'eval.overall', value: grade.score / 100, pass: grade.outcome === 'pass', layer: 'deterministic', at: new Date().toISOString() },
          ],
        }
        trial = {
          caseId: testCase.id,
          repeat,
          outcome: grade.outcome,
          score: grade.score,
          durationMs: execResult.trace.durationMs || (Date.now() - began),
          usage: totalUsage,
          ...(execResult.error ? { error: execResult.error } : {}),
          trace: traceWithScores,
          grade,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const now = new Date().toISOString()
        const durationMs = Date.now() - began
        trial = {
          caseId: testCase.id,
          repeat,
          outcome: 'insufficient',
          score: 0,
          durationMs,
          usage: emptyUsage(),
          error: message,
          trace: {
            traceId: `${runId}:${testCase.id}:${repeat}`,
            source: 'eval',
            name: testCase.id,
            status: 'error',
            startedAt: now,
            endedAt: now,
            durationMs,
            usage: emptyUsage(),
            spans: [],
            bottlenecks: [{ kind: 'exec_error', severity: 'critical', summary: message }],
            input: testCase.input,
          },
          grade: {
            outcome: 'insufficient',
            score: 0,
            graderConfigHash: graderConfigHash(testCase.grader, options.judgeModel),
            layers: {
              deterministic: { total: 0, passed: 0, failed: 0, insufficient: 0 },
              trajectory: { total: 0, passed: 0, failed: 0, insufficient: 0 },
              rubric: { total: 0, passed: 0, failed: 0, insufficient: 0 },
            },
            checks: [{ id: 'exec-exception', layer: 'deterministic', kind: 'execution', outcome: 'insufficient', hard: true, score: 0, reason: message }],
            usage: emptyUsage(),
            durationMs: 0,
          },
        }
      }
      trials.push(trial)
      options.onTrial?.(trial, testCase)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))

  // 按原始用例顺序与重复序号稳定排序，确保报告可对比。
  const order = new Map(activeCases.map((c, i) => [c.id, i]))
  trials.sort((a, b) => (order.get(a.caseId)! - order.get(b.caseId)!) || (a.repeat - b.repeat))

  const caseSummaries: EvalSuiteCaseSummary[] = activeCases.map((c) => {
    const rows = trials.filter((t) => t.caseId === c.id)
    const pass = rows.filter((t) => t.outcome === 'pass').length
    const fail = rows.filter((t) => t.outcome === 'fail').length
    const insufficient = rows.filter((t) => t.outcome === 'insufficient').length
    const totalUsage = rows.reduce((acc, r) => addUsage(acc, r.usage), emptyUsage())
    return {
      caseId: c.id,
      title: c.title,
      difficulty: c.difficulty,
      tags: c.tags ?? [],
      pass,
      fail,
      insufficient,
      repeats,
      allPassed: pass === repeats,
      meanScore: rows.length ? Math.round(rows.reduce((s, r) => s + r.score, 0) / rows.length) : 0,
      avgDurationMs: rows.length ? Math.round(rows.reduce((s, r) => s + r.durationMs, 0) / rows.length) : 0,
      totalUsage,
      graderConfigHash: graderConfigHash(c.grader, options.judgeModel),
    }
  })

  const passedTrials = trials.filter((t) => t.outcome === 'pass').length
  const failedTrials = trials.filter((t) => t.outcome === 'fail').length
  const insufficientTrials = trials.filter((t) => t.outcome === 'insufficient').length
  const passedCases = caseSummaries.filter((c) => c.allPassed).length
  const totalUsage = trials.reduce((acc, t) => addUsage(acc, t.usage), emptyUsage())
  const durations = trials.map((t) => t.durationMs)
  const inferredRecipe = options.targetRecipeKey ?? trials.find((t) => t.trace.recipeKey)?.trace.recipeKey

  const allTags = [...new Set(activeCases.flatMap((c) => c.tags ?? []))].sort()
  const byTag: EvalSuiteTagSummary[] = allTags.map((tag) => {
    const taggedCases = caseSummaries.filter((c) => c.tags.includes(tag))
    const taggedTrials = trials.filter((t) => taggedCases.some((c) => c.caseId === t.caseId))
    const decisive = taggedTrials.filter((t) => t.outcome !== 'insufficient')
    return {
      tag,
      cases: taggedCases.length,
      passAt1: decisive.length ? taggedTrials.filter((t) => t.outcome === 'pass').length / decisive.length : 0,
      passPowK: taggedCases.length ? taggedCases.filter((c) => c.allPassed).length / taggedCases.length : 0,
      meanScore: taggedTrials.length ? Math.round(taggedTrials.reduce((s, t) => s + t.score, 0) / taggedTrials.length) : 0,
    }
  })

  const run: EvalSuiteRun = {
    id: runId,
    suiteId: suite.id,
    suiteTitle: suite.title,
    kind: suite.kind,
    targetLabel: options.targetLabel ?? 'default',
    targetRecipeKey: inferredRecipe,
    judgeModel: options.judgeModel,
    repeats,
    startedAt,
    endedAt: new Date().toISOString(),
    snapshot: {
      casesHash: sha256(canonicalJson(activeCases)).slice(0, 16),
      targetRecipeKey: inferredRecipe,
      graderHash: sha256(canonicalJson(caseSummaries.map((c) => [c.caseId, c.graderConfigHash]))).slice(0, 16),
      judgeModel: options.judgeModel,
    },
    summary: {
      totalCases: activeCases.length,
      totalTrials: trials.length,
      passedTrials,
      failedTrials,
      insufficientTrials,
      passAt1: wilson95(passedTrials, failedTrials),
      passPowK: { rate: activeCases.length ? passedCases / activeCases.length : 0, passedCases, totalCases: activeCases.length, k: repeats },
      meanScore: trials.length ? Math.round(trials.reduce((s, t) => s + t.score, 0) / trials.length) : 0,
      totalUsage,
      avgTokensPerTrial: trials.length ? Math.round((totalUsage.inputTokens + totalUsage.outputTokens) / trials.length) : 0,
      latencyMs: {
        avg: durations.length ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length) : 0,
        p50: percentile(durations, 0.5),
        p95: percentile(durations, 0.95),
      },
      byTag,
    },
    cases: caseSummaries,
    trials,
  }

  if (options.outDir) await saveSuiteRun(options.outDir, run)
  return run
}

/** 对比两次基准运行（基线 vs 候选），输出成对胜负、Pass^k 变化、回归项与成本耗时变化。 */
export function compareSuiteRuns(baseline: EvalSuiteRun, candidate: EvalSuiteRun): EvalSuiteComparison {
  const baseByCase = new Map(baseline.cases.map((c) => [c.caseId, c]))
  let wins = 0, losses = 0, ties = 0, sharedCases = 0
  const regressions: EvalSuiteComparison['regressions'] = []
  const improvements: EvalSuiteComparison['improvements'] = []

  for (const cand of candidate.cases) {
    const base = baseByCase.get(cand.caseId)
    if (!base) continue
    sharedCases++
    const baseRate = base.repeats ? base.pass / base.repeats : 0
    const candRate = cand.repeats ? cand.pass / cand.repeats : 0
    if (base.allPassed && !cand.allPassed) {
      regressions.push({ caseId: cand.caseId, title: cand.title, baselinePass: base.pass, candidatePass: cand.pass, repeats: cand.repeats })
    } else if (!base.allPassed && cand.allPassed) {
      improvements.push({ caseId: cand.caseId, title: cand.title, baselinePass: base.pass, candidatePass: cand.pass, repeats: cand.repeats })
    }
    const diff = (candRate - baseRate) || (Math.abs(cand.meanScore - base.meanScore) >= 5 ? cand.meanScore - base.meanScore : 0)
    if (diff > 1e-9) wins++
    else if (diff < -1e-9) losses++
    else ties++
  }

  const baseTokens = baseline.summary.avgTokensPerTrial
  const candTokens = candidate.summary.avgTokensPerTrial
  const baseLat = baseline.summary.latencyMs.avg
  const candLat = candidate.summary.latencyMs.avg

  let verdict: EvalSuiteComparison['verdict'] = 'inconclusive'
  if (sharedCases >= 3) {
    if (regressions.length > 0 && losses >= wins) verdict = 'worse'
    else if (losses > wins) verdict = 'worse'
    else if (wins > losses && regressions.length === 0) verdict = 'better'
    else if (wins === losses && regressions.length === 0) verdict = 'same'
  }

  return {
    baselineRunId: baseline.id,
    candidateRunId: candidate.id,
    baselineLabel: baseline.targetLabel,
    candidateLabel: candidate.targetLabel,
    sharedCases,
    wins,
    losses,
    ties,
    passAt1Delta: candidate.summary.passAt1.rate - baseline.summary.passAt1.rate,
    passPowKDelta: candidate.summary.passPowK.rate - baseline.summary.passPowK.rate,
    meanScoreDelta: candidate.summary.meanScore - baseline.summary.meanScore,
    tokenDeltaRatio: baseTokens > 0 ? (candTokens - baseTokens) / baseTokens : undefined,
    latencyDeltaRatio: baseLat > 0 ? (candLat - baseLat) / baseLat : undefined,
    regressions,
    improvements,
    verdict,
  }
}

/** 将任意线上/失败的 AgentTrace 一键沉淀为可入库回归的 EvalSuiteCase。 */
export function traceToSuiteCase(
  trace: AgentTrace,
  meta: {
    id: string
    title: string
    difficulty?: EvalCaseDifficulty
    tags?: string[]
    note?: string
    defectId?: string
    input?: Record<string, unknown>
    grader?: HybridGraderSpec
  },
): EvalSuiteCase {
  const okTools = [...new Set(trace.spans.filter((s) => s.kind === 'tool' && s.status === 'ok').map((s) => s.name))]
  const defaultTrajectory: NonNullable<HybridGraderSpec['trajectory']> = [
    { kind: 'max_tool_errors', max: 0, description: '回流用例要求工具零错误' },
    { kind: 'no_bottlenecks', kinds: ['hollow_execution', 'repeated_failure', 'guard_violation', 'node_failed'] },
  ]
  if (okTools.length > 0 && trace.status === 'ok') {
    defaultTrajectory.unshift({ kind: 'must_call_tools', tools: okTools, requireOk: true })
  }
  const input = meta.input ?? (trace.input && typeof trace.input === 'object' && !Array.isArray(trace.input)
    ? (trace.input as Record<string, unknown>)
    : { raw: trace.input })
  return {
    id: meta.id,
    title: meta.title,
    difficulty: meta.difficulty ?? 'P0',
    tags: [...new Set([...(meta.tags ?? []), trace.source, 'regression'])],
    input,
    grader: meta.grader ?? { trajectory: defaultTrajectory },
    reference: trace.output,
    source: { kind: meta.defectId ? 'defect' : 'trace', traceId: trace.traceId, defectId: meta.defectId, note: meta.note },
  }
}

export async function loadSuiteCasesJsonl(filePath: string): Promise<EvalSuiteCase[]> {
  let raw: string
  try { raw = await readFile(filePath, 'utf8') }
  catch (error) { if (isEnoent(error)) return []; throw error }
  const cases: EvalSuiteCase[] = []
  for (const [lineNo, line] of raw.split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) continue
    try {
      const item = JSON.parse(trimmed) as EvalSuiteCase
      if (!item.id || !item.title || !item.grader) throw new Error('缺少 id / title / grader')
      cases.push(item)
    } catch (error) {
      throw new Error(`解析评测集 ${filePath}:${lineNo + 1} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return cases
}

export async function appendSuiteCaseJsonl(filePath: string, item: EvalSuiteCase): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  await appendLine(filePath, JSON.stringify(item))
}

/** 原子覆盖写入套件用例集（JSONL），供 Web 用例编辑器新增/编辑/启停/删除用例使用。 */
export async function saveSuiteCasesJsonl(filePath: string, cases: EvalSuiteCase[]): Promise<void> {
  const seen = new Set<string>()
  for (const item of cases) {
    if (!item.id?.trim() || !item.title?.trim() || !item.grader) {
      throw new Error(`用例定义不合法（缺少 id / title / grader）：${item.id ?? '(空)'}`)
    }
    if (seen.has(item.id)) throw new Error(`用例 ID 重复：${item.id}`)
    seen.add(item.id)
  }
  await mkdir(dirname(filePath), { recursive: true })
  const body = cases.map((c) => JSON.stringify(c)).join('\n')
  await writeFileAtomic(filePath, body ? `${body}\n` : '')
}

export async function loadSuiteManifest(suiteDir: string): Promise<EvalSuiteManifest | undefined> {
  try {
    return JSON.parse(await readFile(join(suiteDir, 'manifest.json'), 'utf8')) as EvalSuiteManifest
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

export async function saveSuiteManifest(suiteDir: string, manifest: EvalSuiteManifest): Promise<EvalSuiteManifest> {
  await mkdir(suiteDir, { recursive: true })
  const saved: EvalSuiteManifest = { ...manifest, updatedAt: new Date().toISOString() }
  await writeFileAtomic(join(suiteDir, 'manifest.json'), `${JSON.stringify(saved, null, 2)}\n`)
  return saved
}

export async function saveSuiteRun(outDir: string, run: EvalSuiteRun): Promise<string> {
  const dir = join(outDir, 'runs')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${run.id}.json`)
  await writeFileAtomic(file, `${JSON.stringify(run, null, 2)}\n`)
  await writeFileAtomic(join(outDir, 'latest.json'), `${JSON.stringify({ runId: run.id, file, endedAt: run.endedAt, summary: run.summary }, null, 2)}\n`)
  return file
}

export async function loadSuiteRun(filePath: string): Promise<EvalSuiteRun> {
  return JSON.parse(await readFile(filePath, 'utf8')) as EvalSuiteRun
}

export async function listSuiteRuns(outDir: string): Promise<EvalSuiteRun[]> {
  const dir = join(outDir, 'runs')
  let files: string[]
  try { files = await readdir(dir) }
  catch (error) { if (isEnoent(error)) return []; throw error }
  const runs = await Promise.all(files.filter((f) => f.endsWith('.json')).map((f) => loadSuiteRun(join(dir, f))))
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

const pct = (value: number) => `${(value * 100).toFixed(1)}%`

/** 格式化人类可读的终端评测摘要报告。 */
export function formatSuiteReport(run: EvalSuiteRun, comparison?: EvalSuiteComparison): string {
  const s = run.summary
  const lines = [
    `=== 基准评测报告：${run.suiteTitle} (${run.id}) ===`,
    `目标：${run.targetLabel}${run.targetRecipeKey ? ` · recipe=${run.targetRecipeKey}` : ''} · casesHash=${run.snapshot.casesHash} · graderHash=${run.snapshot.graderHash}`,
    `Pass@1：${pct(s.passAt1.rate)}（Wilson 95%: ${pct(s.passAt1.low)}–${pct(s.passAt1.high)}, n=${s.passAt1.n}） · 证据不足：${s.insufficientTrials}`,
    `Pass^${s.passPowK.k}：${pct(s.passPowK.rate)}（${s.passPowK.passedCases}/${s.passPowK.totalCases} 用例全通） · 平均分：${s.meanScore}/100`,
    `效率：均值耗时 ${s.latencyMs.avg}ms（P50 ${s.latencyMs.p50}ms / P95 ${s.latencyMs.p95}ms） · 均值 Token ${s.avgTokensPerTrial}（总计 in=${s.totalUsage.inputTokens} out=${s.totalUsage.outputTokens}）`,
  ]
  if (s.byTag.length) {
    lines.push('标签切片：' + s.byTag.map((t) => `${t.tag}(Pass@1=${pct(t.passAt1)}, Pass^${s.passPowK.k}=${pct(t.passPowK)})`).join(' | '))
  }
  lines.push('--- 逐用例 ---')
  for (const c of run.cases) {
    const icon = c.allPassed ? 'PASS' : c.insufficient > 0 && c.fail === 0 ? 'INSUFFICIENT' : 'FAIL'
    lines.push(`  [${icon}] ${c.caseId} ${c.title} · ${c.pass}/${c.repeats} · score=${c.meanScore} · ${c.avgDurationMs}ms`)
    if (!c.allPassed) {
      const failedTrial = run.trials.find((t) => t.caseId === c.caseId && t.outcome !== 'pass')
      const reasons = failedTrial?.grade.checks.filter((ch) => ch.outcome !== 'pass').map((ch) => `[${ch.layer}:${ch.id}] ${ch.reason}`) ?? []
      if (reasons.length) lines.push(`      ↳ ${reasons.slice(0, 3).join(' ; ')}`)
    }
  }
  if (comparison) {
    const sign = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}pp`
    lines.push('--- 基线对比 ---')
    lines.push(`结论：${comparison.verdict} · 胜/负/平=${comparison.wins}/${comparison.losses}/${comparison.ties} · ΔPass@1=${sign(comparison.passAt1Delta)} · ΔPass^k=${sign(comparison.passPowKDelta)} · Δ分=${comparison.meanScoreDelta >= 0 ? '+' : ''}${comparison.meanScoreDelta}`)
    if (comparison.regressions.length) {
      lines.push(`回归用例（${comparison.regressions.length}）：${comparison.regressions.map((r) => `${r.caseId}(${r.baselinePass}→${r.candidatePass})`).join(', ')}`)
    }
  }
  return lines.join('\n')
}
