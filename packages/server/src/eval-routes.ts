import { join } from 'node:path'
import { qualityHandler } from './quality-routes.js'
import { registerLabRoutes } from './eval-lab-routes.js'
import { validateWebSuiteCases } from './eval-suite-policy.js'
import {
  appendSuiteCaseJsonl,
  buildExecutionTrace,
  calibrateFromAnnotations,
  compareSuiteRuns,
  deleteAnnotation,
  enqueueAnnotationsFromSuiteRun,
  enqueueManualAnnotation,
  evaluateJudgeCalibration,
  fromWorkflowTrace,
  getEvalOutput,
  getEvalRun,
  labelAnnotation,
  listChangeEvents,
  listDefects,
  listEvalCases,
  listEvalRuns,
  listSuiteRuns,
  loadAnnotations,
  loadLatestCalibration,
  loadRunGraph,
  loadSkillTriggersJsonl,
  loadSuiteCasesJsonl,
  loadSuiteManifest,
  loadSuiteRun,
  parseEvalTarget,
  readQualityDefect,
  saveSuiteCasesJsonl,
  saveSuiteManifest,
  scorecards,
  traceToSuiteCase,
  updateChangeEventSuite,
  type EngineDeps,
  type EvalCaseDifficulty,
  type EvalSuiteBinding,
  type EvalSuiteCase,
  type EvalSuiteKind,
  type EvalSuiteManifest,
  type JudgeCalibrationSample,
  type JudgeCalibrationThresholds,
  type NodeRecipe,
  type ProjectStores,
  type ScorecardOptions,
} from '@meshonal/core'
import { commandExecutor, type M3Callbacks } from './m3-routes.js'
import { actor, body, HttpError, safeId, text } from './http.js'
import type { Handler } from './routes.js'
import {
  actorLabel,
  compactSuiteRun,
  ensureSuiteManifest,
  getSuiteJob,
  listEvalSuiteOverviews,
  listSuiteJobs,
  startEvalSuiteJob,
  suitesRoot,
  type RunSuiteJobInput,
} from './eval-suite-runner.js'
import { patchedSettings } from './space.js'

export type EvalRuntimeResolver = (stores: ProjectStores) => EngineDeps | Promise<EngineDeps>

/** 评测只能临时改上下文策略；模型、provider、沙箱要走配置修改，否则能绕过审计把密钥发到别的地址或放宽隔离。 */
function benchOverride(value: unknown): RunSuiteJobInput['config'] {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'config 必须是对象')
  const config = value as Record<string, unknown>
  if (Object.keys(config).some((key) => key !== 'contextInline' && key !== 'contextBudgetTokens')) throw new HttpError(400, '评测只能临时覆盖 contextInline、contextBudgetTokens')
  patchedSettings(config, config)
  return config
}
export function registerEvalRoutes(register: (method: string, path: string, handler: Handler) => void, resolveRuntime: EvalRuntimeResolver, options: M3Callbacks = {}, connections?: Set<() => void>): void {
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
  registerLabRoutes(add, resolveRuntime, options, connections)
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

  // ---- 统一基准套件、Web 一键运行、Dataset CRUD、人工标注队列与变更回归联动（docs/design/34 P0–P3） ----
  add('GET', '/api/eval/suites', ({ stores }) => listEvalSuiteOverviews(stores))
  add('POST', '/api/eval/suites', async ({ stores, request }) => {
    const input = await body(request)
    const id = safeId(text(input.id, 'id'))
    const title = text(input.title, 'title')
    const kind = (typeof input.kind === 'string' && ['steward', 'lead', 'skill', 'node', 'workflow'].includes(input.kind) ? input.kind : 'workflow') as EvalSuiteKind
    const dir = join(suitesRoot(stores), id)
    const existing = await loadSuiteManifest(dir)
    const cases = Array.isArray(input.cases) ? validateWebSuiteCases(input.cases) : undefined
    const manifest = await saveSuiteManifest(dir, {
      id,
      title,
      kind,
      description: typeof input.description === 'string' ? input.description : existing?.description,
      config: input.config && typeof input.config === 'object' ? (input.config as EvalSuiteManifest['config']) : existing?.config,
      bindings: Array.isArray(input.bindings) ? (input.bindings as EvalSuiteBinding[]) : existing?.bindings,
    })
    if (cases) await saveSuiteCasesJsonl(join(dir, 'cases.jsonl'), cases)
    return manifest
  })
  add('GET', '/api/eval/suites/jobs', ({ stores, url }) => listSuiteJobs(stores, url.searchParams.get('suiteId') ?? undefined))
  add('GET', '/api/eval/suites/jobs/:jobId', async ({ stores, params }) => {
    const job = await getSuiteJob(stores, safeId(params.jobId!))
    if (!job) throw new HttpError(404, `评测任务不存在：${params.jobId}`)
    return job
  })
  add('GET', '/api/eval/suites/:suiteId/cases', async ({ stores, params }) => {
    const suiteId = safeId(params.suiteId!)
    const dir = join(suitesRoot(stores), suiteId)
    const [manifest, suiteCases] = await Promise.all([
      loadSuiteManifest(dir),
      loadSuiteCasesJsonl(join(dir, 'cases.jsonl')).catch(() => []),
    ])
    const skillName = manifest?.config?.skillName ?? (suiteId.startsWith('skill-') ? suiteId.slice('skill-'.length) : undefined)
    let triggerCases: unknown[] = []
    let fallbackCases: EvalSuiteCase[] = []
    if (skillName) {
      const skillEvalDir = join(stores.paths.skills, safeId(skillName), 'evals')
      ;[triggerCases, fallbackCases] = await Promise.all([
        loadSkillTriggersJsonl(join(skillEvalDir, 'triggers.jsonl')).catch(() => []),
        suiteCases.length ? Promise.resolve([]) : loadSuiteCasesJsonl(join(skillEvalDir, 'cases.jsonl')).catch(() => []),
      ])
    }
    return {
      suiteId,
      manifest,
      cases: suiteCases.length ? suiteCases : fallbackCases,
      triggerCases,
    }
  })
  add('PUT', '/api/eval/suites/:suiteId/cases', async ({ stores, params, request }) => {
    const suiteId = safeId(params.suiteId!)
    const input = await body(request)
    if (!Array.isArray(input.cases)) throw new HttpError(400, 'cases 必须是数组')
    const dir = join(suitesRoot(stores), suiteId)
    await saveSuiteCasesJsonl(join(dir, 'cases.jsonl'), validateWebSuiteCases(input.cases))
    return { suiteId, count: input.cases.length, cases: input.cases }
  })
  add('PUT', '/api/eval/suites/:suiteId/bindings', async ({ stores, params, request }) => {
    const suiteId = safeId(params.suiteId!)
    const input = await body(request)
    if (!Array.isArray(input.bindings)) throw new HttpError(400, 'bindings 必须是数组')
    const dir = join(suitesRoot(stores), suiteId)
    const existing = await loadSuiteManifest(dir)
    const kind: EvalSuiteKind = existing?.kind ?? (suiteId.startsWith('skill-') ? 'skill' : suiteId.startsWith('steward') ? 'steward' : suiteId.startsWith('node-') ? 'node' : 'workflow')
    return saveSuiteManifest(dir, {
      id: suiteId,
      title: existing?.title ?? suiteId,
      kind,
      description: existing?.description,
      config: existing?.config,
      bindings: input.bindings as EvalSuiteBinding[],
    })
  })
  add('POST', '/api/eval/suites/:suiteId/run', async ({ stores, params, request }) => {
    const suiteId = safeId(params.suiteId!)
    const input = await body(request, true)
    const repeats = input.repeats === undefined ? undefined : Number(input.repeats)
    if (repeats !== undefined && (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10)) {
      throw new HttpError(400, 'repeats 必须是 1–10 的整数')
    }
    const by = actor(request, stores)
    return startEvalSuiteJob(stores, resolveRuntime, suiteId, {
      targetLabel: typeof input.targetLabel === 'string' && input.targetLabel.trim() ? input.targetLabel.trim() : undefined,
      repeats,
      concurrency: typeof input.concurrency === 'number' && input.concurrency >= 1 ? Math.min(4, Math.trunc(input.concurrency)) : undefined,
      mode: input.mode === 'version_compare' ? 'version_compare' : input.mode === 'with_vs_without' ? 'with_vs_without' : undefined,
      skillName: typeof input.skillName === 'string' && input.skillName.trim() ? input.skillName.trim() : undefined,
      workflowId: typeof input.workflowId === 'string' && input.workflowId.trim() ? input.workflowId.trim() : undefined,
      role: typeof input.role === 'string' && input.role.trim() ? input.role.trim() : undefined,
      targetId: typeof input.targetId === 'string' && input.targetId.trim() ? input.targetId.trim() : undefined,
      offline: typeof input.offline === 'boolean' ? input.offline : undefined,
      baselineRunId: typeof input.baselineRunId === 'string' && input.baselineRunId.trim() ? safeId(input.baselineRunId.trim()) : undefined,
      autoEnqueueAnnotations: input.autoEnqueueAnnotations === true,
      triggeredBy: actorLabel(by),
      config: benchOverride(input.config),
    })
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
    // 只取原运行实际消费的版本，不把导出时的最新需求当成原始输入。
    const refs = [
      ...events.flatMap(e => e.type === 'node.recipe' ? (e.data as NodeRecipe).inputs ?? [] : []),
      ...Object.values(state.nodes).flatMap(node => node.inputs ?? []),
    ]
    const prdRef = refs.find(ref => ref.workspace === state.requirementId && ref.path === 'inputs/prd.md' && ref.version !== undefined)
    const prd = prdRef && (await stores.workspaces.readArtifact(prdRef))?.toString('utf8')
    const evalCase = traceToSuiteCase(unified, {
      id: caseId,
      title,
      difficulty,
      tags,
      note: typeof input.note === 'string' ? input.note : undefined,
      input: { requirementId: state.requirementId, workflowId: state.workflowId, runId, title, args: state.args,
        ...(prd ? { prd, prdVersion: prdRef?.version } : {}) },
    })
    await ensureSuiteManifest(stores, suiteId, {
      title: suiteId === 'workflow-regressions' ? 'Workflow 线上回归集' : suiteId,
      kind: 'workflow',
      config: { workflowId: state.workflowId },
      bindings: [{ kind: 'workflow', targetId: state.workflowId, mode: 'advise' }],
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

  // ---- 人工标注队列（Annotation Queue）与真实 Meta-Eval 校准 ----
  add('GET', '/api/eval/annotations', async ({ stores, url }) => {
    const status = url.searchParams.get('status')
    const suiteId = url.searchParams.get('suiteId')
    const [all, latestCalibration] = await Promise.all([
      loadAnnotations(stores.meshonalDir),
      loadLatestCalibration(stores.meshonalDir),
    ])
    const items = all.filter(
      (item) => (!status || status === 'all' || item.status === status) && (!suiteId || item.source.suiteId === suiteId),
    )
    return { items, latestCalibration: (suiteId ?? undefined) === latestCalibration?.suiteId ? latestCalibration : undefined }
  })
  add('POST', '/api/eval/annotations/sample', async ({ stores, request }) => {
    const input = await body(request)
    if (input.manual === true) {
      const title = text(input.title, 'title')
      const judgeOutcome = (typeof input.judgeOutcome === 'string' && ['pass', 'fail', 'insufficient'].includes(input.judgeOutcome) ? input.judgeOutcome : 'pass') as 'pass' | 'fail' | 'insufficient'
      const split = input.split === 'dev' ? 'dev' : 'holdout'
      const item = await enqueueManualAnnotation(stores.meshonalDir, {
        source: { kind: 'manual', suiteId: typeof input.suiteId === 'string' ? safeId(input.suiteId) : undefined },
        title,
        inputSummary: typeof input.inputSummary === 'string' ? input.inputSummary : undefined,
        outputSummary: typeof input.outputSummary === 'string' ? input.outputSummary : undefined,
        judgeOutcome,
        split,
        humanOutcome: input.humanOutcome === 'pass' || input.humanOutcome === 'fail' ? input.humanOutcome : undefined,
        humanNote: typeof input.humanNote === 'string' ? input.humanNote : undefined,
      })
      return { added: [item], total: (await loadAnnotations(stores.meshonalDir)).length }
    }
    const suiteId = safeId(text(input.suiteId, 'suiteId'))
    const runsDir = join(suitesRoot(stores), suiteId, 'runs')
    const runId = typeof input.runId === 'string' && input.runId.trim()
      ? safeId(input.runId.trim())
      : (await listSuiteRuns(join(suitesRoot(stores), suiteId)))[0]?.id
    if (!runId) throw new HttpError(404, `套件 ${suiteId} 还没有可抽样的运行记录`)
    let run
    try { run = await loadSuiteRun(join(runsDir, `${runId}.json`)) }
    catch { throw new HttpError(404, `基准评测运行不存在：${runId}`) }
    return enqueueAnnotationsFromSuiteRun(stores.meshonalDir, run, {
      limit: typeof input.limit === 'number' && input.limit >= 1 ? Math.min(50, Math.trunc(input.limit)) : 10,
      split: input.split === 'dev' || input.split === 'holdout' ? input.split : undefined,
      caseId: typeof input.caseId === 'string' ? input.caseId : undefined,
      repeat: typeof input.repeat === 'number' ? input.repeat : undefined,
    })
  })
  add('PATCH', '/api/eval/annotations/:id', async ({ stores, params, request }) => {
    const input = await body(request)
    const by = actor(request, stores)
    return labelAnnotation(stores.meshonalDir, safeId(params.id!), {
      humanOutcome: input.humanOutcome === 'pass' || input.humanOutcome === 'fail' ? input.humanOutcome : undefined,
      split: input.split === 'dev' || input.split === 'holdout' ? input.split : undefined,
      humanNote: typeof input.humanNote === 'string' ? input.humanNote : undefined,
      status: input.status === 'labeled' || input.status === 'skipped' || input.status === 'pending' ? input.status : undefined,
      labeledBy: actorLabel(by),
    })
  })
  add('DELETE', '/api/eval/annotations/:id', async ({ stores, params }) => {
    const removed = await deleteAnnotation(stores.meshonalDir, safeId(params.id!))
    if (!removed) throw new HttpError(404, `标注项不存在：${params.id}`)
    return { removed: true }
  })
  add('POST', '/api/eval/annotations/calibrate', async ({ stores, request }) => {
    const input = await body(request, true)
    return calibrateFromAnnotations(stores.meshonalDir, {
      suiteId: typeof input.suiteId === 'string' && input.suiteId.trim() ? safeId(input.suiteId.trim()) : undefined,
      judgeModel: typeof input.judgeModel === 'string' && input.judgeModel.trim() ? input.judgeModel.trim() : undefined,
      graderConfigHash: typeof input.graderConfigHash === 'string' ? input.graderConfigHash : undefined,
      thresholds: (input.thresholds && typeof input.thresholds === 'object' ? input.thresholds : undefined) as JudgeCalibrationThresholds | undefined,
    })
  })

  // ---- 变更回归联动事件流 ----
  add('GET', '/api/eval/change-events', ({ stores }) => listChangeEvents(stores.meshonalDir))
  add('POST', '/api/eval/change-events/:eventId/run', async ({ stores, params, request }) => {
    const eventId = safeId(params.eventId!)
    const input = await body(request, true)
    const events = await listChangeEvents(stores.meshonalDir)
    const event = events.find((e) => e.id === eventId)
    if (!event) throw new HttpError(404, `变更事件不存在：${eventId}`)
    const requestedSuite = typeof input.suiteId === 'string' && input.suiteId.trim() ? safeId(input.suiteId.trim()) : undefined
    const targets = requestedSuite ? event.matchedSuites.filter((s) => s.suiteId === requestedSuite) : event.matchedSuites
    if (!targets.length) throw new HttpError(404, '未找到对应的绑定套件')
    const by = actor(request, stores)
    const jobs = []
    for (const target of targets) {
      const job = await startEvalSuiteJob(stores, resolveRuntime, target.suiteId, {
        targetLabel: `chg:${event.targetKind}/${event.targetId}`,
        triggeredBy: actorLabel(by),
        changeEventId: event.id,
        policy: { minPassPowK: target.minPassPowK, maxRegressionCases: target.maxRegressionCases },
      })
      await updateChangeEventSuite(stores.meshonalDir, event.id, target.suiteId, { jobId: job.id, status: 'running' })
      jobs.push(job)
    }
    return { eventId: event.id, jobs }
  })

  add('GET', '/api/requirements/:id/defects', async ({ stores, params }) => Promise.all((await listDefects(stores, safeId(params.id!))).map(async defect => ({ ...await readQualityDefect(stores, params.id!, defect.id), ...(defect.attributing ? { attributing: true } : {}) }))))
  add('POST', '/api/requirements/:id/defects', write('defect.report', (params) => ({ requirementId: safeId(params.id!) })))
  add('POST', '/api/requirements/:id/defects/:defectId/attribute', write('defect.attribute', (params) => ({ requirementId: safeId(params.id!), defectId: params.defectId })))
  add('POST', '/api/requirements/:id/defects/:defectId/confirm', write('defect.confirm', (params) => ({ requirementId: safeId(params.id!), defectId: params.defectId })))
}
