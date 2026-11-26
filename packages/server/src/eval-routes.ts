import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { qualityHandler } from './quality-routes.js'
import {
  appendSuiteCaseJsonl,
  buildExecutionTrace,
  compareSuiteRuns,
  evaluateJudgeCalibration,
  fromWorkflowTrace,
  getEvalOutput,
  getEvalRun,
  listDefects,
  listEvalCases,
  listEvalRuns,
  listSuiteRuns,
  loadRunGraph,
  loadSuiteCasesJsonl,
  loadSuiteRun,
  parseEvalTarget,
  readQualityDefect,
  scorecards,
  traceToSuiteCase,
  type EngineDeps,
  type EvalCaseDifficulty,
  type EvalSuiteRun,
  type JudgeCalibrationSample,
  type JudgeCalibrationThresholds,
  type ProjectStores,
  type ScorecardOptions,
} from '@taktflow/core'
import { commandExecutor, type M3Callbacks } from './m3-routes.js'
import { body, HttpError, safeId, text } from './http.js'
import type { Handler } from './routes.js'

const suitesRoot = (stores: ProjectStores) => join(stores.taktDir, 'evals', 'suites')
const compactSuiteRun = (run: EvalSuiteRun) => ({ ...run, trials: [] })

export type EvalRuntimeResolver = (stores: ProjectStores) => EngineDeps | Promise<EngineDeps>
export function registerEvalRoutes(register: (method: string, path: string, handler: Handler) => void, resolveRuntime: EvalRuntimeResolver, options: M3Callbacks = {}): void {
  const { execute } = commandExecutor({ ...options, resolveRuntime })
  const write = (id: string, fixed: (params: Record<string, string>) => Record<string, unknown> = () => ({})): Handler => async ({ stores, request, params }) => {
    const { reason, ...input } = await body(request, id === 'defect.attribute')
    return execute(stores, request, id, { ...input, ...fixed(params) }, ['eval.sample', 'eval.retire'].includes(id) ? text(reason, 'reason') : reason === undefined ? `${id} via web` : text(reason, 'reason'))
  }
  const add: typeof register = (method, path, handler) => register(method, path, qualityHandler(async (context) => {
    try { return await handler(context) } catch (error) {
      if (error instanceof HttpError) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (/不存在/.test(message)) throw new HttpError(404, message)
      if (/必须|不能|非法|无效|不合法|缺少|没有|重复|只支持/.test(message) || error instanceof TypeError) throw new HttpError(400, message)
      throw error
    }
  }))
  add('POST', '/api/eval/samples', write('eval.sample'))
  add('POST', '/api/eval/samples/:caseId/retire', write('eval.retire', params => ({ caseId: params.caseId })))
  add('GET', '/api/eval/scorecards', ({ stores, url }) => scorecards(stores, { by: (url.searchParams.get('by') ?? 'node') as ScorecardOptions['by'], workflowId: url.searchParams.get('workflow') ?? undefined }))
  add('GET', '/api/eval/cases', ({ stores, url }) => listEvalCases(stores, url.searchParams.has('target') ? parseEvalTarget(url.searchParams.get('target')!) : undefined,
    { includeRetired: ['1', 'true'].includes(url.searchParams.get('retired') ?? '') }))
  add('POST', '/api/eval/cases/collect', write('eval.collect'))
  add('GET', '/api/eval/runs', ({ stores }) => listEvalRuns(stores))
  add('GET', '/api/eval/runs/:id', ({ stores, params }) => getEvalRun(stores, params.id!))
  add('GET', '/api/eval/runs/:id/output', ({ stores, params, url }) => getEvalOutput(stores, params.id!, text(url.searchParams.get('case'), 'case'), text(url.searchParams.get('variant'), 'variant')))
  add('POST', '/api/eval/runs', write('eval.run'))

  // ---- 统一基准套件、Trace 回流与评委校准（docs/design/34） ----
  add('GET', '/api/eval/suites', async ({ stores }) => {
    const root = suitesRoot(stores)
    let dirs: Array<{ name: string; isDirectory(): boolean }> = []
    try { dirs = await readdir(root, { withFileTypes: true }) } catch { dirs = [] }
    const suites = await Promise.all(
      dirs.filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name)).map(async (d) => {
        const dir = join(root, d.name)
        const [runs, cases] = await Promise.all([
          listSuiteRuns(dir),
          loadSuiteCasesJsonl(join(dir, 'cases.jsonl')).catch(() => []),
        ])
        const latest = runs[0]
        return {
          suiteId: d.name,
          suiteTitle: latest?.suiteTitle ?? d.name,
          kind: latest?.kind ?? 'workflow',
          caseCount: Math.max(cases.length, latest?.summary.totalCases ?? 0),
          runCount: runs.length,
          latestRun: latest ? compactSuiteRun(latest) : undefined,
          runs: runs.slice(0, 20).map(compactSuiteRun),
        }
      }),
    )
    return suites
  })
  add('GET', '/api/eval/suites/:suiteId/runs', async ({ stores, params }) => {
    const dir = join(suitesRoot(stores), safeId(params.suiteId!))
    return (await listSuiteRuns(dir)).map(compactSuiteRun)
  })
  add('GET', '/api/eval/suites/:suiteId/runs/:runId', async ({ stores, params }) => {
    const file = join(suitesRoot(stores), safeId(params.suiteId!), 'runs', `${safeId(params.runId!)}.json`)
    try { return await loadSuiteRun(file) } catch { throw new HttpError(404, `基准评测运行不存在：${params.runId}`) }
  })
  add('POST', '/api/eval/suites/compare', async ({ stores, request }) => {
    const input = await body(request)
    const suiteId = safeId(text(input.suiteId, 'suiteId'))
    const baselineId = safeId(text(input.baselineRunId, 'baselineRunId'))
    const candidateId = safeId(text(input.candidateRunId, 'candidateRunId'))
    const runsDir = join(suitesRoot(stores), suiteId, 'runs')
    try {
      const [baseline, candidate] = await Promise.all([
        loadSuiteRun(join(runsDir, `${baselineId}.json`)),
        loadSuiteRun(join(runsDir, `${candidateId}.json`)),
      ])
      return compareSuiteRuns(baseline, candidate)
    } catch {
      throw new HttpError(404, '指定的基线或候选运行不存在')
    }
  })
  add('POST', '/api/eval/traces/export-case', async ({ stores, request }) => {
    const input = await body(request)
    const runId = safeId(text(input.runId, 'runId'))
    const suiteId = safeId(typeof input.suiteId === 'string' && input.suiteId.trim() ? input.suiteId.trim() : 'workflow-regressions')
    const state = await stores.runs.get(runId)
    if (!state) throw new HttpError(404, `运行不存在：${runId}`)
    const [events, snapshot, records] = await Promise.all([
      stores.events.read(runId),
      stores.runs.getWorkflow(runId),
      loadRunGraph(stores, runId),
    ])
    const execTrace = buildExecutionTrace(state, events, snapshot ?? {
      id: state.workflowId, title: state.workflowId, version: state.workflowVersion, stages: [], nodes: [],
    }, records)
    const unified = fromWorkflowTrace(execTrace, { workflowVersion: state.workflowVersion })
    const caseId = typeof input.caseId === 'string' && input.caseId.trim() ? safeId(input.caseId.trim()) : `reg-${runId.slice(-10)}`
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : `回归：${state.requirementId} (${state.workflowId})`
    const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : [state.workflowId]
    const difficulty = (typeof input.difficulty === 'string' && ['P0', 'P1', 'edge', 'adversarial'].includes(input.difficulty) ? input.difficulty : 'P0') as EvalCaseDifficulty
    const evalCase = traceToSuiteCase(unified, {
      id: caseId,
      title,
      difficulty,
      tags,
      note: typeof input.note === 'string' ? input.note : undefined,
      input: { requirementId: state.requirementId, workflowId: state.workflowId, runId },
    })
    const file = join(suitesRoot(stores), suiteId, 'cases.jsonl')
    await appendSuiteCaseJsonl(file, evalCase)
    return { suiteId, evalCase }
  })
  add('POST', '/api/eval/calibrate', async ({ request }) => {
    const input = await body(request)
    if (!Array.isArray(input.samples)) throw new HttpError(400, 'samples 必须是标注样本数组')
    return evaluateJudgeCalibration(input.samples as JudgeCalibrationSample[], {
      judgeModel: typeof input.judgeModel === 'string' ? input.judgeModel : undefined,
      graderConfigHash: typeof input.graderConfigHash === 'string' ? input.graderConfigHash : undefined,
      thresholds: (input.thresholds && typeof input.thresholds === 'object' ? input.thresholds : undefined) as JudgeCalibrationThresholds | undefined,
    })
  })

  add('GET', '/api/requirements/:id/defects', async ({ stores, params }) => Promise.all((await listDefects(stores, safeId(params.id!))).map(async defect => ({ ...await readQualityDefect(stores, params.id!, defect.id), ...(defect.attributing ? { attributing: true } : {}) }))))
  add('POST', '/api/requirements/:id/defects', write('defect.report', (params) => ({ requirementId: safeId(params.id!) })))
  add('POST', '/api/requirements/:id/defects/:defectId/attribute', write('defect.attribute', (params) => ({ requirementId: safeId(params.id!), defectId: params.defectId })))
  add('POST', '/api/requirements/:id/defects/:defectId/confirm', write('defect.confirm', (params) => ({ requirementId: safeId(params.id!), defectId: params.defectId })))
}
