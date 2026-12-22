import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  benchConfig,
  compareSuiteRuns,
  createSimpleTrace,
  discoverBoundSuites,
  enqueueAnnotationsFromSuiteRun,
  evalSkillTrigger,
  evaluateRegressionGate,
  fromStewardMessage,
  initProject,
  listSuiteRuns,
  loadPlugins,
  loadSkillTriggersJsonl,
  loadSuiteCasesJsonl,
  loadSuiteManifest,
  loadSuiteRun,
  mergeConfigPatch,
  readSkillMeta,
  recordChangeEvent,
  runEvalSuite,
  runNodeSandboxEval,
  runSkillEval,
  runWorkflowBenchmark,
  saveSuiteManifest,
  saveSuiteRun,
  StewardAgent,
  updateChangeEventSuite,
  validateWorkflow,
  type EngineDeps,
  type EvalChangeEvent,
  type EvalSuiteBinding,
  type EvalSuiteCase,
  type EvalSuiteComparison,
  type EvalSuiteKind,
  type EvalSuiteManifest,
  type EvalSuiteRun,
  type MeshonalConfig,
  type NodeSandboxCase,
  type ProjectStores,
  type SkillTriggerCase,
  type SkillTriggerReport,
  type WorkflowBenchCase,
  type WorkflowBenchMetrics,
  type WorkflowDefinition,
  type Actor,
} from '@meshonal/core'
import { stewardModel } from './knowledge-runtime.js'
import { attachLessons } from './commands.js'
import { HttpError, safeId } from './http.js'
import { validateWebSuiteCases } from './eval-suite-policy.js'
import { atomicWrite } from './space.js'
import type { EvalRuntimeResolver } from './eval-routes.js'

export const actorLabel = (by: Actor): string => (by.type === 'agent' ? by.role : by.id)

export interface EvalSuiteJob {
  id: string
  suiteId: string
  suiteTitle: string
  kind: EvalSuiteKind
  status: 'running' | 'succeeded' | 'failed'
  startedAt: string
  endedAt?: string
  progress: { completed: number; total: number; message?: string }
  runId?: string
  baselineRunId?: string
  comparison?: EvalSuiteComparison
  triggerReport?: SkillTriggerReport
  workflowMetrics?: WorkflowBenchMetrics
  gate?: { passed: boolean; warnings: string[] }
  error?: string
  triggeredBy?: string
  changeEventId?: string
}

export interface RunSuiteJobInput {
  targetLabel?: string
  repeats?: number
  concurrency?: number
  mode?: 'with_vs_without' | 'version_compare'
  skillName?: string
  workflowId?: string
  role?: string
  targetId?: string
  offline?: boolean
  baselineRunId?: string
  autoEnqueueAnnotations?: boolean
  triggeredBy?: string
  changeEventId?: string
  policy?: { minPassPowK?: number; maxRegressionCases?: number }
  /** 只用于 workflow 套件：在沿用的空间配置上临时改上下文策略，同一批用例跑两组即可 A/B（docs/design/07）。 */
  config?: Pick<MeshonalConfig, 'contextInline' | 'contextBudgetTokens'>
}

export interface EvalSuiteOverviewItem {
  suiteId: string
  suiteTitle: string
  kind: EvalSuiteKind
  description?: string
  caseCount: number
  triggerCaseCount?: number
  runCount: number
  manifest?: EvalSuiteManifest
  bindings: EvalSuiteBinding[]
  activeJob?: EvalSuiteJob
  latestRun?: EvalSuiteRun
  runs: EvalSuiteRun[]
}

export const suitesRoot = (stores: ProjectStores) => join(stores.meshonalDir, 'evals', 'suites')
export const compactSuiteRun = (run: EvalSuiteRun): EvalSuiteRun => ({ ...run, trials: [] })

const jobsFile = (stores: ProjectStores) => join(stores.meshonalDir, 'evals', 'suite-jobs.json')
const MAX_JOBS = 40

/** 进程内活跃任务表（key = `${projectDir}::${jobId}`），用于实时进度查询，结束后同时持久化到磁盘。 */
const activeJobs = new Map<string, EvalSuiteJob>()
const activePromises = new Map<string, Promise<void>>()

async function loadPersistedJobs(stores: ProjectStores): Promise<EvalSuiteJob[]> {
  try {
    const parsed = JSON.parse(await readFile(jobsFile(stores), 'utf8')) as EvalSuiteJob[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function persistJob(stores: ProjectStores, job: EvalSuiteJob): Promise<void> {
  const existing = await loadPersistedJobs(stores)
  const filtered = existing.filter((j) => j.id !== job.id)
  const next = [job, ...filtered].slice(0, MAX_JOBS)
  await mkdir(join(stores.meshonalDir, 'evals'), { recursive: true })
  await atomicWrite(jobsFile(stores), `${JSON.stringify(next, null, 2)}\n`)
}

export async function listSuiteJobs(stores: ProjectStores, suiteId?: string): Promise<EvalSuiteJob[]> {
  const persisted = await loadPersistedJobs(stores)
  const merged = new Map<string, EvalSuiteJob>()
  for (const j of persisted) merged.set(j.id, j)
  const prefix = `${stores.projectDir}::`
  for (const [k, j] of activeJobs.entries()) {
    if (k.startsWith(prefix)) merged.set(j.id, j)
  }
  return [...merged.values()]
    .filter((j) => !suiteId || j.suiteId === suiteId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

export async function getSuiteJob(stores: ProjectStores, jobId: string): Promise<EvalSuiteJob | undefined> {
  const mem = activeJobs.get(`${stores.projectDir}::${jobId}`)
  if (mem) return mem
  return (await loadPersistedJobs(stores)).find((j) => j.id === jobId)
}

/** 仅用于测试：等待指定后台评测任务结束。 */
export function waitSuiteJob(stores: ProjectStores, jobId: string): Promise<void> {
  return activePromises.get(`${stores.projectDir}::${jobId}`) ?? Promise.resolve()
}

function inferKind(suiteId: string, manifest?: EvalSuiteManifest, latest?: EvalSuiteRun): EvalSuiteKind {
  if (manifest?.kind) return manifest.kind
  if (latest?.kind) return latest.kind
  if (suiteId.startsWith('skill-')) return 'skill'
  if (suiteId.startsWith('steward')) return 'steward'
  if (suiteId.startsWith('node-')) return 'node'
  return 'workflow'
}

/** 扫描 .meshonal/evals/suites 与 skills/<name>/evals 自动汇总全部基准套件。 */
export async function listEvalSuiteOverviews(stores: ProjectStores): Promise<EvalSuiteOverviewItem[]> {
  const root = suitesRoot(stores)
  const suiteIds = new Set<string>()
  try {
    for (const d of await readdir(root, { withFileTypes: true })) {
      if (d.isDirectory()) suiteIds.add(d.name)
    }
  } catch { /* 尚无套件目录 */ }

  // 自动发现空间技能自带的 skills/<name>/evals/{triggers,cases}.jsonl
  const discoveredSkills = new Map<string, string>()
  try {
    for (const d of await readdir(stores.paths.skills, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const evalDir = join(stores.paths.skills, d.name, 'evals')
      const [tr, cs] = await Promise.all([
        loadSkillTriggersJsonl(join(evalDir, 'triggers.jsonl')).catch(() => []),
        loadSuiteCasesJsonl(join(evalDir, 'cases.jsonl')).catch(() => []),
      ])
      if (tr.length || cs.length) {
        const sid = `skill-${d.name}`
        suiteIds.add(sid)
        discoveredSkills.set(sid, d.name)
      }
    }
  } catch { /* 尚无技能目录 */ }

  const jobs = await listSuiteJobs(stores)
  const items = await Promise.all(
    [...suiteIds].sort((a, b) => a.localeCompare(b)).map(async (suiteId): Promise<EvalSuiteOverviewItem> => {
      const dir = join(root, suiteId)
      const [manifest, runs, suiteCases] = await Promise.all([
        loadSuiteManifest(dir),
        listSuiteRuns(dir),
        loadSuiteCasesJsonl(join(dir, 'cases.jsonl')).catch(() => []),
      ])
      const latest = runs[0]
      const kind = inferKind(suiteId, manifest, latest)
      const skillName = manifest?.config?.skillName ?? discoveredSkills.get(suiteId) ?? (kind === 'skill' ? suiteId.replace(/^skill-/, '') : undefined)

      let skillCases: EvalSuiteCase[] = []
      let triggerCases: SkillTriggerCase[] = []
      if (kind === 'skill' && skillName) {
        const evalDir = join(stores.paths.skills, safeId(skillName), 'evals')
        ;[skillCases, triggerCases] = await Promise.all([
          suiteCases.length ? Promise.resolve([]) : loadSuiteCasesJsonl(join(evalDir, 'cases.jsonl')).catch(() => []),
          loadSkillTriggersJsonl(join(evalDir, 'triggers.jsonl')).catch(() => []),
        ])
      }
      const effectiveCases = suiteCases.length ? suiteCases : skillCases
      const activeJob = jobs.find((j) => j.suiteId === suiteId && j.status === 'running')
      const title = manifest?.title ?? latest?.suiteTitle ?? (skillName ? `Skill · ${skillName}` : suiteId)
      return {
        suiteId,
        suiteTitle: title,
        kind,
        description: manifest?.description,
        caseCount: Math.max(effectiveCases.length, triggerCases.length, latest?.summary.totalCases ?? 0),
        ...(triggerCases.length ? { triggerCaseCount: triggerCases.length } : {}),
        runCount: runs.length,
        ...(manifest ? { manifest } : {}),
        bindings: manifest?.bindings ?? [],
        ...(activeJob ? { activeJob } : {}),
        latestRun: latest ? compactSuiteRun(latest) : undefined,
        runs: runs.slice(0, 20).map(compactSuiteRun),
      }
    }),
  )
  return items
}

async function resolveWorkflowDefinition(stores: ProjectStores, workflowId?: string): Promise<WorkflowDefinition> {
  // 1) 从插件加载
  const plugins = await loadPlugins(stores.config, stores.projectDir, (u) => import(u)).catch(() => ({ workflows: [] as WorkflowDefinition[] }))
  if (workflowId) {
    const fromPlugin = plugins.workflows.find((w) => w.id === workflowId)
    if (fromPlugin) return fromPlugin
  } else if (plugins.workflows.length) {
    return plugins.workflows[0]!
  }

  // 2) 从 workflows 目录动态导入 .workflow.ts / .mjs / .js
  const candidates: string[] = []
  if (workflowId) {
    safeId(workflowId)
    candidates.push(
      join(stores.paths.workflows, `${workflowId}.workflow.ts`),
      join(stores.paths.workflows, `${workflowId}.workflow.mjs`),
      join(stores.paths.workflows, `${workflowId}.workflow.js`),
    )
  } else {
    try {
      const files = await readdir(stores.paths.workflows)
      for (const f of files.sort()) {
        if (/\.workflow\.(ts|mjs|js)$/.test(f)) candidates.push(join(stores.paths.workflows, f))
      }
    } catch { /* ignore */ }
  }
  for (const file of candidates) {
    try {
      const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`) as { default?: unknown }
      if (mod.default) {
        validateWorkflow(mod.default)
        return mod.default
      }
    } catch { /* 尝试下一候选 */ }
  }

  throw new Error(`找不到可执行的工作流定义：${workflowId ?? '(默认)'}，请先确认 workflows 目录或插件配置`)
}

async function runStewardSuiteInServer(
  stores: ProjectStores,
  suiteId: string,
  suiteTitle: string,
  cases: EvalSuiteCase[],
  input: RunSuiteJobInput,
  onProgress: (completed: number, total: number) => void,
): Promise<EvalSuiteRun> {
  const { createStewardDeps } = await import('./steward-routes.js')
  const repeats = input.repeats ?? 1
  const activeCount = cases.filter((c) => !c.disabled).length
  const total = activeCount * repeats
  let completed = 0

  const modelInfo = input.offline ? undefined : stewardModel([stores], { trust: 'confirm', digestTimes: [] })
  if (!input.offline && !modelInfo?.chat) throw new Error('当前空间没有可用的总管对话模型，请检查模型配置或明确选择离线评测')
  const targetLabel = input.targetLabel ?? (input.offline ? 'steward-offline' : `steward/${modelInfo?.info.model ?? 'configured'}`)

  return runEvalSuite(
    { id: suiteId, title: suiteTitle, kind: 'steward', defaultRepeats: repeats, cases },
    async (testCase) => {
      const tempRoot = await mkdtemp(join(tmpdir(), 'meshonal-web-steward-eval-'))
      const spaceName = 'eval-space'
      const spaceDir = join(tempRoot, spaceName)
      const sandboxStores = await initProject(spaceDir, { name: spaceName })
      // 为离线或回归用例注入最小运行态，使管家查询类用例也能稳定验证
      const reqTitle = typeof testCase.input.requirementTitle === 'string' ? testCase.input.requirementTitle : '订单导出报表支持 CSV'
      await sandboxStores.workspaces.createRequirement({ id: 'REQ-001', title: reqTitle })
      const deps = createStewardDeps({ spacesDir: tempRoot }, 'eval-runner')
      if (modelInfo?.chat) deps.chat = modelInfo.chat
      const agent = new StewardAgent(deps, 'eval-runner')
      try {
        const text = String(testCase.input.text ?? testCase.input.prompt ?? testCase.title)
        const message = await agent.ask({ text })
        const saved = (await agent.store.messages(message.threadId)).find((item) => item.id === message.id)
        const trace = (await agent.getTrace(message.id)) ?? fromStewardMessage(message, { userText: text })
        return {
          text: message.text,
          error: message.status !== 'done'
            ? message.error ?? '总管未完成本次回答'
            : Boolean(message.offline) !== Boolean(input.offline) ? '实际执行方式与请求的在线或离线模式不符' : undefined,
          structured: {
            status: message.status,
            offline: message.offline,
            blocks: saved?.blocks ?? message.blocks ?? [],
            persistedBlocksMatch: JSON.stringify(saved?.blocks ?? []) === JSON.stringify(message.blocks ?? []),
            recipeKey: message.recipeKey,
            traceId: message.traceId,
          },
          trace,
        }
      } finally {
        await agent.drain()
        agent.close()
        await rm(tempRoot, { recursive: true, force: true })
      }
    },
    {
      repeats,
      concurrency: input.concurrency ?? 1,
      targetLabel,
      executionMode: input.offline ? 'offline' : 'live',
      onTrial: () => {
        completed++
        onProgress(completed, total)
      },
    },
  )
}

async function runSkillTriggerOnlySuite(
  stores: ProjectStores,
  suiteId: string,
  suiteTitle: string,
  skillName: string,
  triggerCases: SkillTriggerCase[],
  input: RunSuiteJobInput,
  onProgress: (completed: number, total: number) => void,
): Promise<{ run: EvalSuiteRun; triggerReport: SkillTriggerReport }> {
  const skillDir = join(stores.paths.skills, skillName)
  const meta = await readSkillMeta(skillDir, skillName)
  const triggerReport = await evalSkillTrigger(meta, triggerCases)
  const byId = new Map(triggerReport.results.map((r) => [r.id, r]))
  const suiteCases: EvalSuiteCase[] = triggerCases.map((tc) => ({
    id: tc.id,
    title: `${tc.shouldTrigger ? '应触发' : '不应触发'}：${tc.query}`,
    tags: tc.tags ?? [tc.shouldTrigger ? 'positive' : 'negative'],
    input: { query: tc.query, shouldTrigger: tc.shouldTrigger },
    grader: {
      deterministic: [{ kind: 'field_assert', path: 'correct', op: 'equals', value: true }],
    },
  }))
  let completed = 0
  const repeats = input.repeats ?? 1
  const total = suiteCases.length * repeats
  const run = await runEvalSuite(
    { id: suiteId, title: suiteTitle, kind: 'skill', defaultRepeats: repeats, cases: suiteCases },
    async (c) => {
      const r = byId.get(c.id)!
      const text = `triggered=${r.triggered} expected=${r.shouldTrigger} score=${r.score.toFixed(2)}`
      return {
        text,
        structured: r,
        trace: createSimpleTrace({ source: 'skill', name: `${skillName}:${c.id}`, input: c.input, output: r }),
      }
    },
    {
      repeats,
      executionMode: 'offline',
      targetLabel: input.targetLabel ?? `skill:${skillName} (Trigger)`,
      onTrial: () => {
        completed++
        onProgress(completed, total)
      },
    },
  )
  return { run, triggerReport }
}

/** 异步启动任意类型的基准套件评测（skill / node / workflow / steward），立即返回任务对象，后台执行并写盘。 */
export async function startEvalSuiteJob(
  stores: ProjectStores,
  resolveRuntime: EvalRuntimeResolver,
  suiteId: string,
  input: RunSuiteJobInput = {},
): Promise<EvalSuiteJob> {
  const dir = join(suitesRoot(stores), suiteId)
  const [manifest, existingRuns, suiteCases] = await Promise.all([
    loadSuiteManifest(dir),
    listSuiteRuns(dir),
    loadSuiteCasesJsonl(join(dir, 'cases.jsonl')),
  ])
  validateWebSuiteCases(suiteCases, { existing: true })
  const kind = inferKind(suiteId, manifest, existingRuns[0])
  if (kind === 'lead') throw new HttpError(400, '当前没有独立的 Lead 评测执行器，请使用工作流套件验证交付流程')
  if (input.config && kind !== 'workflow') throw new HttpError(400, '只有 workflow 套件能临时覆盖配置')
  const suiteTitle = manifest?.title ?? existingRuns[0]?.suiteTitle ?? suiteId
  const baseline = input.baselineRunId ? existingRuns.find(run => run.id === input.baselineRunId) : existingRuns[0]
  if (input.baselineRunId && !baseline) throw new HttpError(404, `基线评测运行不存在：${input.baselineRunId}`)
  const baselineRunId = baseline?.id
  const repeats = input.repeats ?? manifest?.config?.repeats ?? baseline?.repeats ?? 1

  const job: EvalSuiteJob = {
    id: `job-${randomUUID().slice(0, 8)}`,
    suiteId,
    suiteTitle,
    kind,
    status: 'running',
    startedAt: new Date().toISOString(),
    progress: { completed: 0, total: Math.max(1, suiteCases.filter((c) => !c.disabled).length * repeats), message: '正在初始化评测环境' },
    baselineRunId,
    triggeredBy: input.triggeredBy,
    changeEventId: input.changeEventId,
  }
  const key = `${stores.projectDir}::${job.id}`
  activeJobs.set(key, job)
  await persistJob(stores, job)

  const setProgress = (completed: number, total: number, message?: string) => {
    job.progress = { completed, total: Math.max(1, total), message }
  }

  const execPromise = (async () => {
    try {
      const concurrency = input.concurrency ?? manifest?.config?.concurrency ?? 1
      if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10 || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4) {
        throw new HttpError(400, '评测重复次数必须为 1–10，并发数必须为 1–4')
      }
      let candidateRun: EvalSuiteRun | undefined
      let pairedBaseline: EvalSuiteRun | undefined

      if (kind === 'steward') {
        if (!suiteCases.length) throw new Error(`管家套件 ${suiteId} 还没有用例，请先在「用例集」添加或从管家对话沉淀用例`)
        setProgress(0, suiteCases.length * repeats, '正在运行管家基准套件')
        candidateRun = await runStewardSuiteInServer(stores, suiteId, suiteTitle, suiteCases, { ...input, repeats, concurrency, offline: input.offline ?? manifest?.config?.offline }, (c, t) => setProgress(c, t, `已完成 ${c}/${t} 次试跑`))
      } else if (kind === 'skill') {
        const skillName = input.skillName ?? manifest?.config?.skillName ?? suiteId.replace(/^skill-/, '')
        const skillEvalDir = join(stores.paths.skills, safeId(skillName), 'evals')
        const [triggerCases, fallbackSkillCases] = await Promise.all([
          loadSkillTriggersJsonl(join(skillEvalDir, 'triggers.jsonl')).catch(() => []),
          suiteCases.length ? Promise.resolve([]) : loadSuiteCasesJsonl(join(skillEvalDir, 'cases.jsonl')).catch(() => []),
        ])
        const cases = validateWebSuiteCases(suiteCases.length ? suiteCases : fallbackSkillCases, { existing: true })
        if (!cases.length && !triggerCases.length) {
          throw new Error(`技能 ${skillName} 还没有测试用例，请先添加用例或创建 skills/${skillName}/evals/triggers.jsonl`)
        }
        if (!cases.length && triggerCases.length) {
          setProgress(0, triggerCases.length * repeats, `正在评测技能 ${skillName} 触发准确率`)
          const res = await runSkillTriggerOnlySuite(stores, suiteId, suiteTitle, skillName, triggerCases, { ...input, repeats }, (c, t) => setProgress(c, t, `已完成 ${c}/${t} 条触发验证`))
          candidateRun = res.run
          job.triggerReport = res.triggerReport
        } else {
          setProgress(0, cases.length * repeats, `正在隔离评测技能 ${skillName}`)
          const deps = await resolveRuntime(stores)
          const report = await runSkillEval(deps, {
            skillName,
            mode: input.mode ?? manifest?.config?.skillMode ?? 'with_vs_without',
            baselineRun: baseline,
            cases,
            triggerCases,
            repeats,
            concurrency,
          })
          candidateRun = report.candidateRun
          pairedBaseline = report.baselineRun
          job.triggerReport = report.trigger
        }
      } else if (kind === 'node') {
        if (!suiteCases.length) throw new Error(`写型节点套件 ${suiteId} 还没有用例，请先在「用例集」添加用例`)
        const role = input.role ?? manifest?.config?.role ?? 'dev'
        const targetId = input.targetId ?? manifest?.config?.targetId ?? suiteId
        setProgress(0, suiteCases.length * repeats, `正在沙箱重放节点 ${role}`)
        const deps = await resolveRuntime(stores)
        const report = await runNodeSandboxEval(deps, {
          targetId,
          role,
          cases: suiteCases as NodeSandboxCase[],
          candidate: { id: 'candidate', label: input.targetLabel ?? `node:${role}` },
          repeats,
          concurrency,
        })
        candidateRun = report.candidateRun
        pairedBaseline = report.baselineRun
      } else {
        if (!suiteCases.length) throw new Error(`Workflow 套件 ${suiteId} 还没有用例，请先在「用例集」添加或从运行 Trace 沉淀用例`)
        const active = suiteCases.filter(c => !c.disabled)
        const firstInputWf = active.find(c => typeof c.input.workflowId === 'string')?.input.workflowId
        const workflowId = input.workflowId ?? manifest?.config?.workflowId ?? (typeof firstInputWf === 'string' ? firstInputWf : undefined)
        for (const c of active) {
          if (c.input.workflowId && c.input.workflowId !== workflowId) throw new Error(`用例 ${c.id} 与当前工作流不一致，请分开评测`)
          if ((c.source?.kind === 'trace' || c.source?.traceId) && (typeof c.input.prd !== 'string' || !c.input.prd.trim())) {
            throw new Error(`用例 ${c.id} 没有可核对的原始需求，请在 input.prd 补充需求正文后重跑`)
          }
        }
        setProgress(0, suiteCases.length * repeats, `正在隔离执行工作流 ${workflowId ?? '(默认)'}`)
        const [deps, workflow] = await Promise.all([resolveRuntime(stores), resolveWorkflowDefinition(stores, workflowId)])
        attachLessons(stores)
        const wfCases: WorkflowBenchCase[] = suiteCases.map((c) => ({
          ...c,
          input: {
            requirementId: typeof c.input.requirementId === 'string' ? c.input.requirementId : undefined,
            title: typeof c.input.title === 'string' ? c.input.title : c.title,
            outputPath: typeof c.input.outputPath === 'string' ? c.input.outputPath : undefined,
            prd: typeof c.input.prd === 'string' ? c.input.prd : JSON.stringify(c.input),
            args: c.input.args && typeof c.input.args === 'object' ? (c.input.args as Record<string, unknown>) : undefined,
            fixtureFiles: c.input.fixtureFiles && typeof c.input.fixtureFiles === 'object' ? (c.input.fixtureFiles as Record<string, string>) : undefined,
          },
        }))
        const report = await runWorkflowBenchmark({
          suiteId,
          suiteTitle,
          workflow,
          profiles: deps.profiles,
          harnesses: deps.harnesses,
          cases: wfCases,
          targetLabel: input.targetLabel ?? [`${workflow.id}@${workflow.version}`, input.config && JSON.stringify(input.config)].filter(Boolean).join(' · '),
          repeats,
          concurrency,
          autoApprove: true,
          config: mergeConfigPatch(benchConfig(stores.config), input.config ?? {}) as Partial<MeshonalConfig>,
          runtime: { sandbox: deps.sandbox, skillsDir: deps.skillsDir, bridge: deps.bridge },
          lessons: stores.lessons && { store: stores.lessons, config: stores.config.lessons },
        })
        candidateRun = report.run
        job.workflowMetrics = report.workflowMetrics
      }

      if (candidateRun) {
        // Web 历史列表、详情及人工抽样只读取套件目录的 runs，不沿用 CLI 的分组子目录。
        if (pairedBaseline) {
          if (pairedBaseline !== baseline) await saveSuiteRun(dir, pairedBaseline)
        }
        const gateBaseline = baseline ?? pairedBaseline
        job.baselineRunId = gateBaseline?.id
        job.runId = candidateRun.id
        if (gateBaseline) job.comparison = compareSuiteRuns(gateBaseline, candidateRun)
        const gate = evaluateRegressionGate(gateBaseline, candidateRun, input.policy)
        candidateRun.gate = gate
        await saveSuiteRun(dir, candidateRun)
        job.gate = gate

        if (input.autoEnqueueAnnotations) {
          await enqueueAnnotationsFromSuiteRun(stores.meshonalDir, candidateRun, { limit: 6 }).catch(() => {})
        }
        if (input.changeEventId) {
          await updateChangeEventSuite(stores.meshonalDir, input.changeEventId, suiteId, {
            jobId: job.id,
            status: gate.status,
            baselineRunId: gateBaseline?.id,
            candidateRunId: candidateRun.id,
            verdict: gate.verdict,
            passPowK: gate.passPowK,
            baselinePassPowK: gate.baselinePassPowK,
            regressionCount: gate.regressionCount,
            gatePassed: gate.passed,
            gateWarnings: [...gate.warnings, ...gate.notes],
          }).catch(() => {})
        }
      }

      job.status = 'succeeded'
      job.endedAt = new Date().toISOString()
      job.progress = { completed: job.progress.total, total: job.progress.total, message: '评测完成' }
    } catch (error) {
      job.status = 'failed'
      job.endedAt = new Date().toISOString()
      job.error = error instanceof Error ? error.message : String(error)
      job.progress = { ...job.progress, message: '执行失败' }
      if (input.changeEventId) {
        await updateChangeEventSuite(stores.meshonalDir, input.changeEventId, suiteId, {
          jobId: job.id,
          status: 'failed',
          error: job.error,
        }).catch(() => {})
      }
    } finally {
      await persistJob(stores, job).catch(() => {})
      activeJobs.delete(key)
      activePromises.delete(key)
    }
  })()

  activePromises.set(key, execPromise)
  return job
}

/** 变更回归钩子：Skill / Workflow / Role / Proposal 改动后自动匹配绑定套件，advise 记告警，auto_run 自动后台跑回归。 */
export async function notifyEvalChange(
  stores: ProjectStores,
  resolveRuntime: EvalRuntimeResolver | undefined,
  change: {
    targetKind: 'skill' | 'workflow' | 'role' | 'steward'
    targetId: string
    actor?: string
    reason?: string
    summary: string
  },
): Promise<EvalChangeEvent | undefined> {
  const matches = await discoverBoundSuites(stores, change.targetKind, change.targetId)
  if (!matches.length) return undefined

  const event = await recordChangeEvent(stores.meshonalDir, {
    actor: change.actor,
    reason: change.reason,
    targetKind: change.targetKind,
    targetId: change.targetId,
    summary: change.summary,
    matchedSuites: matches.map((m) => ({
      suiteId: m.suiteId,
      suiteTitle: m.suiteTitle,
      kind: m.kind,
      mode: m.mode,
      minPassPowK: m.minPassPowK,
      maxRegressionCases: m.maxRegressionCases,
      status: m.mode === 'auto_run' ? 'running' : 'advised',
    })),
  })

  for (const m of matches) {
    if (m.mode !== 'auto_run') continue
    const resolver: EvalRuntimeResolver = resolveRuntime ?? (async (s) => ({ stores: s, profiles: {}, harnesses: {}, knowledge: [] }))
    const job = await startEvalSuiteJob(stores, resolver, m.suiteId, {
      targetLabel: `auto:${change.targetKind}/${change.targetId}`,
      triggeredBy: change.actor ?? 'change-hook',
      changeEventId: event.id,
      policy: { minPassPowK: m.minPassPowK, maxRegressionCases: m.maxRegressionCases },
    })
    await updateChangeEventSuite(stores.meshonalDir, event.id, m.suiteId, { jobId: job.id, status: 'running' })
  }

  return event
}

/** 确保套件目录存在 manifest.json（供新建套件或首次回流用例时使用）。 */
export async function ensureSuiteManifest(
  stores: ProjectStores,
  suiteId: string,
  defaults: Omit<EvalSuiteManifest, 'id'>,
): Promise<EvalSuiteManifest> {
  const dir = join(suitesRoot(stores), suiteId)
  const existing = await loadSuiteManifest(dir)
  if (existing) return existing
  return saveSuiteManifest(dir, { id: suiteId, ...defaults })
}
