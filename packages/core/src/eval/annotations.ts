import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isEnoent, writeFileAtomic } from '../store/fs-utils.js'
import {
  evaluateJudgeCalibration,
  type JudgeCalibrationReport,
  type JudgeCalibrationSample,
  type JudgeCalibrationThresholds,
} from './calibration.js'
import type { EvalSuiteRun, EvalSuiteTrial } from './suite.js'

export interface EvalAnnotationItem {
  id: string
  createdAt: string
  updatedAt: string
  status: 'pending' | 'labeled' | 'skipped'
  source: {
    kind: 'suite_trial' | 'workflow_run' | 'steward_message' | 'manual'
    suiteId?: string
    runId?: string
    caseId?: string
    trial?: number
    messageId?: string
    traceId?: string
  }
  title: string
  inputSummary?: string
  outputSummary?: string
  judgeModel?: string
  graderConfigHash?: string
  judgeOutcome: 'pass' | 'fail' | 'insufficient'
  judgeScore?: number
  judgeReasons?: string[]
  split: 'dev' | 'holdout'
  humanOutcome?: 'pass' | 'fail'
  humanNote?: string
  labeledBy?: string
  labeledAt?: string
}

export interface EvalCalibrationSnapshot {
  calibratedAt: string
  sampleCount: number
  suiteId?: string
  report: JudgeCalibrationReport
}

const queueFile = (meshonalDir: string) => join(meshonalDir, 'evals', 'annotations', 'queue.json')
const calibrationFile = (meshonalDir: string) => join(meshonalDir, 'evals', 'annotations', 'latest-calibration.json')

function preview(value: unknown, max = 360): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw
}

export async function loadAnnotations(meshonalDir: string): Promise<EvalAnnotationItem[]> {
  try {
    const parsed = JSON.parse(await readFile(queueFile(meshonalDir), 'utf8')) as EvalAnnotationItem[]
    return Array.isArray(parsed) ? parsed : []
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
}

export async function saveAnnotations(meshonalDir: string, items: EvalAnnotationItem[]): Promise<void> {
  const file = queueFile(meshonalDir)
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, `${JSON.stringify(items, null, 2)}\n`)
}

export async function loadLatestCalibration(meshonalDir: string): Promise<EvalCalibrationSnapshot | undefined> {
  try {
    return JSON.parse(await readFile(calibrationFile(meshonalDir), 'utf8')) as EvalCalibrationSnapshot
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

export async function saveLatestCalibration(meshonalDir: string, snapshot: EvalCalibrationSnapshot): Promise<void> {
  const file = calibrationFile(meshonalDir)
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, `${JSON.stringify(snapshot, null, 2)}\n`)
}

function trialPriority(t: EvalSuiteTrial): number {
  // 优先抽样失败、证据不足、或边界分数（45–80）样本，提升人工标注信息增益
  if (t.outcome === 'insufficient') return 0
  if (t.outcome === 'fail') return 1
  if (t.score >= 45 && t.score <= 85) return 2
  return 3
}

/** 从一次套件运行中按风险优先级抽样真实 Trial 进入人工标注队列，自动去重并均衡切分 dev / holdout。 */
export async function enqueueAnnotationsFromSuiteRun(
  meshonalDir: string,
  run: EvalSuiteRun,
  options: { limit?: number; split?: 'dev' | 'holdout'; caseId?: string; repeat?: number } = {},
): Promise<{ added: EvalAnnotationItem[]; total: number }> {
  const existing = await loadAnnotations(meshonalDir)
  const dedupKey = (s: EvalAnnotationItem['source']) => `${s.suiteId ?? ''}:${s.runId ?? ''}:${s.caseId ?? ''}:${s.trial ?? ''}`
  const seen = new Set(existing.filter((x) => x.source.kind === 'suite_trial').map((x) => dedupKey(x.source)))

  let pool = [...run.trials]
  if (options.caseId) pool = pool.filter((t) => t.caseId === options.caseId)
  if (options.repeat !== undefined) pool = pool.filter((t) => t.repeat === options.repeat)
  pool.sort((a, b) => trialPriority(a) - trialPriority(b) || a.score - b.score)

  const limit = Math.max(1, options.limit ?? 10)
  const caseTitles = new Map(run.cases.map((c) => [c.caseId, c.title]))
  let devCount = existing.filter((x) => x.split === 'dev').length
  let holdoutCount = existing.filter((x) => x.split === 'holdout').length
  const now = new Date().toISOString()
  const added: EvalAnnotationItem[] = []

  for (const trial of pool) {
    if (added.length >= limit) break
    const source: EvalAnnotationItem['source'] = {
      kind: 'suite_trial',
      suiteId: run.suiteId,
      runId: run.id,
      caseId: trial.caseId,
      trial: trial.repeat,
      traceId: trial.trace.traceId,
    }
    if (seen.has(dedupKey(source))) continue
    seen.add(dedupKey(source))

    const split: 'dev' | 'holdout' = options.split ?? (holdoutCount <= devCount ? 'holdout' : 'dev')
    if (split === 'holdout') holdoutCount++
    else devCount++

    const reasons = trial.grade.checks
      .filter((ch) => ch.outcome !== 'pass' || ch.reason)
      .slice(0, 4)
      .map((ch) => `[${ch.layer}:${ch.id}] ${ch.outcome}${ch.reason ? ` - ${ch.reason}` : ''}`)

    added.push({
      id: `ann-${randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
      status: 'pending',
      source,
      title: `${caseTitles.get(trial.caseId) ?? trial.caseId} (#${trial.repeat + 1})`,
      inputSummary: preview(trial.trace.input),
      outputSummary: preview(trial.trace.output),
      judgeModel: run.snapshot.judgeModel,
      graderConfigHash: run.snapshot.graderHash,
      judgeOutcome: trial.outcome,
      judgeScore: trial.score,
      judgeReasons: reasons,
      split,
    })
  }

  const next = [...added, ...existing]
  await saveAnnotations(meshonalDir, next)
  return { added, total: next.length }
}

/** 录入一条待标注项（例如从 Workflow 运行、Steward 回复或手工构造）。 */
export async function enqueueManualAnnotation(
  meshonalDir: string,
  item: Omit<EvalAnnotationItem, 'id' | 'createdAt' | 'updatedAt' | 'status'> & { status?: EvalAnnotationItem['status'] },
): Promise<EvalAnnotationItem> {
  const existing = await loadAnnotations(meshonalDir)
  const now = new Date().toISOString()
  const created: EvalAnnotationItem = {
    ...item,
    id: `ann-${randomUUID().slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
    status: item.status ?? (item.humanOutcome ? 'labeled' : 'pending'),
    ...(item.humanOutcome ? { labeledAt: now } : {}),
  }
  await saveAnnotations(meshonalDir, [created, ...existing])
  return created
}

export async function labelAnnotation(
  meshonalDir: string,
  id: string,
  patch: { humanOutcome?: 'pass' | 'fail'; split?: 'dev' | 'holdout'; humanNote?: string; status?: 'labeled' | 'skipped' | 'pending'; labeledBy?: string },
): Promise<EvalAnnotationItem> {
  const items = await loadAnnotations(meshonalDir)
  const idx = items.findIndex((x) => x.id === id)
  if (idx === -1) throw new Error(`标注项不存在：${id}`)
  const current = items[idx]!
  const now = new Date().toISOString()
  const nextOutcome = patch.humanOutcome !== undefined ? patch.humanOutcome : current.humanOutcome
  const nextStatus = patch.status ?? (nextOutcome ? 'labeled' : current.status)
  const updated: EvalAnnotationItem = {
    ...current,
    ...(patch.split ? { split: patch.split } : {}),
    ...(patch.humanNote !== undefined ? { humanNote: patch.humanNote } : {}),
    humanOutcome: nextStatus === 'pending' ? undefined : nextOutcome,
    status: nextStatus,
    labeledBy: patch.labeledBy ?? current.labeledBy,
    labeledAt: nextStatus === 'labeled' ? now : current.labeledAt,
    updatedAt: now,
  }
  items[idx] = updated
  await saveAnnotations(meshonalDir, items)
  return updated
}

export async function deleteAnnotation(meshonalDir: string, id: string): Promise<boolean> {
  const items = await loadAnnotations(meshonalDir)
  const next = items.filter((x) => x.id !== id)
  if (next.length === items.length) return false
  await saveAnnotations(meshonalDir, next)
  return true
}

/** 基于标注队列中所有已完成人工判定的样本执行真实 Meta-Eval 评委校准，并持久化最新结论。 */
export async function calibrateFromAnnotations(
  meshonalDir: string,
  options: { suiteId?: string; judgeModel?: string; graderConfigHash?: string; thresholds?: JudgeCalibrationThresholds } = {},
): Promise<{ report: JudgeCalibrationReport; sampleCount: number; samples: JudgeCalibrationSample[]; calibratedAt: string }> {
  const items = await loadAnnotations(meshonalDir)
  const labeled = items.filter(
    (x) =>
      x.status === 'labeled' &&
      (x.humanOutcome === 'pass' || x.humanOutcome === 'fail') &&
      (!options.suiteId || x.source.suiteId === options.suiteId) &&
      (!options.judgeModel || x.judgeModel === options.judgeModel) &&
      (!options.graderConfigHash || x.graderConfigHash === options.graderConfigHash),
  )
  const samples: JudgeCalibrationSample[] = labeled.map((x) => ({
    id: x.id,
    split: x.split,
    humanOutcome: x.humanOutcome!,
    judgeOutcome: x.judgeOutcome,
    note: x.humanNote,
  }))
  const identities = new Set(labeled.map((x) => JSON.stringify([x.judgeModel, x.graderConfigHash])))
  const mixed = identities.size > 1
  const report = evaluateJudgeCalibration(mixed ? [] : samples, {
    judgeModel: options.judgeModel ?? (mixed ? undefined : labeled[0]?.judgeModel),
    graderConfigHash: options.graderConfigHash ?? (mixed ? undefined : labeled[0]?.graderConfigHash),
    thresholds: options.thresholds,
  })
  if (mixed) report.warnings.unshift('标注来自不同模型或评分配置，必须先选定一个版本再校准')
  const calibratedAt = new Date().toISOString()
  await saveLatestCalibration(meshonalDir, { calibratedAt, sampleCount: samples.length, suiteId: options.suiteId, report })
  return { report, sampleCount: samples.length, samples, calibratedAt }
}
