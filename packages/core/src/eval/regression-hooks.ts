import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import { fileExists, isEnoent, writeFileAtomic } from '../store/fs-utils.js'
import {
  compareSuiteRuns,
  loadSuiteManifest,
  suiteEvidenceIssue,
  type EvalSuiteComparison,
  type EvalSuiteKind,
  type EvalSuiteRun,
  type SuiteGateSnapshot,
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

export interface EvalRegressionGateResult extends SuiteGateSnapshot {
  status: 'passed' | 'inconclusive' | 'regressed' | 'below_threshold'
  verdict?: EvalSuiteComparison['verdict']
  regressionCount: number
  passPowK: number
  baselinePassPowK?: number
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
  const minPassPowK = policy.minPassPowK ?? 1
  const maxRegressionCases = policy.maxRegressionCases ?? 0
  const { passPowK: { rate: passPowK, k } } = candidate.summary
  const diff = baseline && compareSuiteRuns(baseline, candidate)
  const warnings: string[] = []
  const notes: string[] = []
  const result: EvalRegressionGateResult = {
    passed: false, status: 'inconclusive', warnings, notes, minPassPowK, maxRegressionCases, passPowK,
    regressionCount: diff?.regressions.length ?? 0, verdict: diff?.verdict,
    baselineRunId: baseline?.id, baselinePassPowK: baseline?.summary.passPowK.rate,
  }
  const issue = diff ? diff.incomparableReason : suiteEvidenceIssue(candidate)
  if (issue) {
    warnings.push(issue)
    result.verdict = 'inconclusive'
    return result
  }

  const mode = candidate.snapshot.executionMode
  if (mode === 'simulated') warnings.push('包含模拟执行，只能验证运行流程，不能放行真实输出')
  if (mode === 'offline') warnings.push('离线执行只能验证本地规则，不能放行在线输出')
  const content = candidate.cases.filter(c => c.checksContent && c.scope === 'output' && c.inputHash)
  const inputs = new Set(content.map(c => c.inputHash)).size
  if (!inputs) warnings.push('缺少输出内容检查，请补充期望回答或产物正文。仅检查过程、状态或长度不能验证内容')
  else if (inputs < 3) notes.push(`内容检查只覆盖 ${inputs} 个不同的输入，结论仅适用于这些用例，无法判断整体趋势`)
  if (warnings.length) {
    result.verdict = 'inconclusive'
    return result
  }

  if (!Number.isFinite(minPassPowK) || minPassPowK < 0 || minPassPowK > 1 ||
    !Number.isSafeInteger(maxRegressionCases) || maxRegressionCases < 0) {
    warnings.push('门禁配置无效，通过率应为 0–1，回归用例上限应为非负整数')
    return result
  }

  const contentPassed = content.filter(c => c.allPassed).length
  if (!contentPassed) warnings.push('没有任何输出用例连续通过，即使基线同样失败或下限为零也不能放行')
  if (passPowK + 1e-12 < minPassPowK) {
    warnings.push(`Pass^${k}=${(passPowK * 100).toFixed(1)}% 低于${policy.minPassPowK === undefined ? '默认' : ''}门禁下限 ${(minPassPowK * 100).toFixed(1)}%`)
  } else if (contentPassed / content.length + 1e-12 < minPassPowK) {
    warnings.push(`输出用例仅 ${contentPassed}/${content.length} 条连续通过，未达到 ${(minPassPowK * 100).toFixed(1)}% 下限。过程检查不计入输出通过率`)
  }
  if (diff && diff.regressions.length > maxRegressionCases) {
    warnings.push(`相对基线回归 ${diff.regressions.length} 题（上限 ${maxRegressionCases}）：${diff.regressions.slice(0, 3).map(r => r.caseId).join(', ')}`)
  }
  if (diff?.verdict === 'worse' && (policy.maxRegressionCases === undefined || !diff.regressions.length)) {
    warnings.push(`相对基线整体退化（ΔPass^k=${(diff.passPowKDelta * 100).toFixed(1)}pp）`)
  }
  result.passed = warnings.length === 0
  result.status = result.passed ? 'passed' : diff?.verdict === 'worse' || result.regressionCount > maxRegressionCases ? 'regressed' : 'below_threshold'
  return result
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
