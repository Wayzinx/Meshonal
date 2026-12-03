import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import { fileExists, isEnoent, writeFileAtomic } from '../store/fs-utils.js'
import {
  compareSuiteRuns,
  loadSuiteManifest,
  type EvalSuiteComparison,
  type EvalSuiteKind,
  type EvalSuiteRun,
} from './suite.js'

export type EvalChangeTargetKind = 'skill' | 'workflow' | 'role' | 'steward' | 'proposal'

export interface BoundSuiteMatch {
  suiteId: string
  suiteTitle: string
  kind: EvalSuiteKind
  mode: 'advise' | 'auto_run'
  minPassPowK?: number
  maxRegressionCases?: number
}

export interface EvalChangeMatchedSuite {
  suiteId: string
  suiteTitle: string
  kind: EvalSuiteKind
  mode: 'advise' | 'auto_run'
  minPassPowK?: number
  maxRegressionCases?: number
  jobId?: string
  status: 'advised' | 'queued' | 'running' | 'passed' | 'regressed' | 'inconclusive' | 'below_threshold' | 'failed'
  baselineRunId?: string
  candidateRunId?: string
  verdict?: EvalSuiteComparison['verdict']
  passPowK?: number
  baselinePassPowK?: number
  regressionCount?: number
  gatePassed?: boolean
  gateWarnings?: string[]
  error?: string
}

export interface EvalChangeEvent {
  id: string
  at: string
  actor?: string
  reason?: string
  targetKind: EvalChangeTargetKind
  targetId: string
  summary: string
  matchedSuites: EvalChangeMatchedSuite[]
}

export interface EvalRegressionGateResult {
  passed: boolean
  verdict?: EvalSuiteComparison['verdict']
  regressionCount: number
  passPowK: number
  baselinePassPowK?: number
  warnings: string[]
}

const eventsFile = (meshonalDir: string) => join(meshonalDir, 'evals', 'change-events.json')
const MAX_CHANGE_EVENTS = 50

/** 发现绑定到指定变更目标的基准套件：同时支持显式 manifest.bindings 与目录命名约定。 */
export async function discoverBoundSuites(
  stores: ProjectStores,
  targetKind: 'skill' | 'workflow' | 'role' | 'steward',
  targetId: string,
): Promise<BoundSuiteMatch[]> {
  const suitesDir = join(stores.meshonalDir, 'evals', 'suites')
  const matched = new Map<string, BoundSuiteMatch>()

  let dirs: Array<{ name: string; isDirectory(): boolean }> = []
  try { dirs = await readdir(suitesDir, { withFileTypes: true }) } catch { dirs = [] }

  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const suiteDir = join(suitesDir, d.name)
    const manifest = await loadSuiteManifest(suiteDir)
    const kind: EvalSuiteKind = manifest?.kind ?? (d.name.startsWith('skill-') ? 'skill' : d.name.startsWith('steward') ? 'steward' : d.name.startsWith('node-') ? 'node' : 'workflow')
    const title = manifest?.title ?? d.name

    // 1) 显式 bindings 优先
    const explicit = manifest?.bindings?.find((b) => b.kind === targetKind && (b.targetId === targetId || b.targetId === '*'))
    if (explicit) {
      matched.set(d.name, {
        suiteId: d.name,
        suiteTitle: title,
        kind,
        mode: explicit.mode ?? 'advise',
        minPassPowK: explicit.minPassPowK,
        maxRegressionCases: explicit.maxRegressionCases,
      })
      continue
    }

    // 2) 命名与配置约定自动发现
    const byConvention =
      (targetKind === 'skill' && (manifest?.config?.skillName === targetId || d.name === `skill-${targetId}`)) ||
      (targetKind === 'workflow' && (manifest?.config?.workflowId === targetId || d.name === `workflow-${targetId}` || d.name === targetId)) ||
      (targetKind === 'role' && kind === 'node' && (manifest?.config?.role === targetId || d.name === `node-${targetId}`)) ||
      (targetKind === 'steward' && kind === 'steward')
    if (byConvention) {
      matched.set(d.name, { suiteId: d.name, suiteTitle: title, kind, mode: 'advise' })
    }
  }

  // 3) 技能目录下自带 skills/<name>/evals/{triggers,cases}.jsonl 时自动识别为可回归技能套件
  if (targetKind === 'skill') {
    const skillEvalDir = join(stores.paths.skills, targetId, 'evals')
    const hasSkillEval =
      (await fileExists(join(skillEvalDir, 'cases.jsonl'))) ||
      (await fileExists(join(skillEvalDir, 'triggers.jsonl')))
    const sid = `skill-${targetId}`
    if (hasSkillEval && !matched.has(sid)) {
      matched.set(sid, { suiteId: sid, suiteTitle: `Skill · ${targetId}`, kind: 'skill', mode: 'advise' })
    }
  }

  return [...matched.values()].sort((a, b) => a.suiteId.localeCompare(b.suiteId))
}

/** 评估变更回归门禁：结合 Pass^k 下限与相对基线的回归题数给出红/绿结论。 */
export function evaluateRegressionGate(
  baseline: EvalSuiteRun | undefined,
  candidate: EvalSuiteRun,
  policy: { minPassPowK?: number; maxRegressionCases?: number } = {},
): EvalRegressionGateResult {
  const warnings: string[] = []
  const passPowK = candidate.summary.passPowK.rate
  let verdict: EvalSuiteComparison['verdict'] | undefined
  let regressionCount = 0
  let baselinePassPowK: number | undefined

  if (baseline) baselinePassPowK = baseline.summary.passPowK.rate
  if (baseline && (baseline.snapshot.casesHash !== candidate.snapshot.casesHash
    || baseline.snapshot.graderHash !== candidate.snapshot.graderHash || baseline.repeats !== candidate.repeats)) {
    verdict = 'inconclusive'
    warnings.push('基线与候选的用例、评分配置或重复次数不一致，不能用于回归放行')
  } else if (baseline) {
    const diff = compareSuiteRuns(baseline, candidate)
    verdict = diff.verdict
    regressionCount = diff.regressions.length
    const maxReg = policy.maxRegressionCases ?? 0
    if (regressionCount > maxReg) {
      warnings.push(`相对基线回归 ${regressionCount} 题（上限 ${maxReg}）：${diff.regressions.slice(0, 3).map((r) => r.caseId).join(', ')}`)
    }
    if (diff.verdict === 'worse') {
      warnings.push(`相对基线整体退化（ΔPass^k=${(diff.passPowKDelta * 100).toFixed(1)}pp）`)
    }
  }

  if (policy.minPassPowK !== undefined && passPowK + 1e-12 < policy.minPassPowK) {
    warnings.push(`Pass^${candidate.summary.passPowK.k}=${(passPowK * 100).toFixed(1)}% 低于门禁下限 ${(policy.minPassPowK * 100).toFixed(1)}%`)
  }
  if (candidate.summary.passedTrials + candidate.summary.failedTrials === 0) {
    warnings.push('没有有效的试跑结论，不能据此通过回归门禁')
  }
  if (!baseline && policy.minPassPowK === undefined && candidate.summary.failedTrials > 0) {
    warnings.push(`首次基准运行存在 ${candidate.summary.failedTrials} 次失败试跑`)
  }

  return { passed: warnings.length === 0, verdict, regressionCount, passPowK, baselinePassPowK, warnings }
}

export async function listChangeEvents(meshonalDir: string): Promise<EvalChangeEvent[]> {
  try {
    const parsed = JSON.parse(await readFile(eventsFile(meshonalDir), 'utf8')) as EvalChangeEvent[]
    return Array.isArray(parsed) ? parsed : []
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
}

export async function recordChangeEvent(
  meshonalDir: string,
  input: Omit<EvalChangeEvent, 'id' | 'at'>,
): Promise<EvalChangeEvent> {
  const events = await listChangeEvents(meshonalDir)
  const created: EvalChangeEvent = {
    ...input,
    id: `chg-${randomUUID().slice(0, 8)}`,
    at: new Date().toISOString(),
  }
  const next = [created, ...events].slice(0, MAX_CHANGE_EVENTS)
  const file = eventsFile(meshonalDir)
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
  return created
}

export async function updateChangeEventSuite(
  meshonalDir: string,
  eventId: string,
  suiteId: string,
  patch: Partial<EvalChangeMatchedSuite>,
): Promise<EvalChangeEvent | undefined> {
  const events = await listChangeEvents(meshonalDir)
  const event = events.find((e) => e.id === eventId)
  if (!event) return undefined
  const target = event.matchedSuites.find((s) => s.suiteId === suiteId)
  if (!target) return undefined
  Object.assign(target, patch)
  const file = eventsFile(meshonalDir)
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, `${JSON.stringify(events, null, 2)}\n`)
  return event
}
