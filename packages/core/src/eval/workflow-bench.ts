import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentProfile, HarnessAdapter, MeshonalConfig, WorkflowDefinition } from '../types.js'
import type { EngineDeps, LessonRecall, LessonStore } from '../interfaces.js'
import { createEngine } from '../engine/index.js'
import { createLessonRecall } from '../lessons/recall.js'
import { buildExecutionTrace } from '../insights/execution-trace.js'
import { eventMetrics } from '../insights/event-metrics.js'
import { initProject } from '../store/project.js'
import { assertNoSymlinks, fileExists } from '../store/fs-utils.js'
import { assertArtifactPath } from '../store/paths.js'
import { loadRunGraph } from '../store/run-graph.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { fromWorkflowTrace } from './trace.js'
import type { RubricJudgeFn } from './graders.js'
import { runEvalSuite, type EvalSuiteCase, type EvalSuiteRun } from './suite.js'

export interface WorkflowBenchCase extends EvalSuiteCase {
  input: {
    requirementId?: string
    title: string
    prd: string
    /** 指定本次运行的交付产物时，文本断言直接核对其正文。 */
    outputPath?: string
    args?: Record<string, unknown>
    /** 写入隔离临时项目目录的夹具源码/测试文件。 */
    fixtureFiles?: Record<string, string>
    /** 可选外部夹具目录（整体复制到独立临时目录）。 */
    fixtureDir?: string
  }
}

export interface WorkflowBenchOptions {
  suiteId?: string
  suiteTitle?: string
  workflow: WorkflowDefinition
  profiles: Record<string, AgentProfile>
  harnesses: Record<string, HarnessAdapter>
  cases: WorkflowBenchCase[]
  targetLabel?: string
  repeats?: number
  concurrency?: number
  autoApprove?: boolean
  judge?: RubricJudgeFn
  judgeModel?: string
  outDir?: string
  /** 临时项目的配置，通常是 benchConfig(空间配置) 再叠加要比较的改动：同一批用例分别跑两组即可 A/B（docs/design/07）。 */
  config?: Partial<MeshonalConfig>
  /** 空间运行时里不绑定项目目录的部分，照真实运行传入。仓库管理器不传，临时项目不能碰真实仓库。 */
  runtime?: Pick<EngineDeps, 'sandbox' | 'skillsDir' | 'bridge'>
  /**
   * 空间经验库：照真实运行召回，但不回写成败——评测失败两次就会让真实经验退役；
   * 也不留对照组，两组 A/B 注入同样的经验。
   */
  lessons?: { store: LessonStore; config?: MeshonalConfig['lessons'] }
}

/**
 * 基准从空间配置里沿用的部分，让用例和真实运行用同样的角色路由、模型、重试、预算、沙箱、协议桥和上下文策略。
 * 没写执行器的角色靠空间默认，不带就会报错；评测要可比，所以固定按顺序派，不让成绩和负载影响选谁。仓库、成员、Lead、自动化、知识库、
 * 配额守卫和跨运行预算策略不带：临时项目不能指向真实仓库，后几项依赖空间自己的账本。经验库另走 lessons 只读召回。
 */
const INHERITED_CONFIG = ['roles', 'models', 'providers', 'retry', 'output', 'budget', 'sandbox', 'bridge', 'contextBudgetTokens', 'contextInline'] as const

export function benchConfig(config: MeshonalConfig): Partial<MeshonalConfig> {
  const inherited = Object.fromEntries(INHERITED_CONFIG.filter((key) => config[key] !== undefined).map((key) => [key, config[key]]))
  return structuredClone({ ...inherited, scheduling: { ...(config.scheduling?.harness ? { harness: config.scheduling.harness } : {}), strategy: 'ordered' } })
}

export interface WorkflowBenchMetrics {
  /** 端到端通过率（Pass@1，结合确定性验收与轨迹断言，而非仅 COMPLETED）。 */
  deliveryPassAt1: number
  /** 连续 repeats 次全通过率（Pass^k）。 */
  deliveryPassPowK: number
  /** 疑似空转（hollow_execution）出现的 trial 比例。 */
  hollowRate: number
  avgActiveMs: number
  avgWaitMs: number
  avgHumanInterventions: number
  avgLoopIterations: number
  avgTokens: number
  totalCostUsd: number
}

export interface WorkflowBenchReport {
  run: EvalSuiteRun
  workflowMetrics: WorkflowBenchMetrics
}

/**
 * 端到端 Multi-Agent Workflow 基准评测（docs/design/34 P2）：
 * 每条用例在全新隔离临时项目中真实跑完整个 DAG 引擎，捕获 RunExecutionTrace 并投影为 AgentTrace，
 * 用三层混合 Grader 校验最终代码/产物/命令测试与过程卡点，计算交付率、Pass^k、空转率与成本。
 */
export async function runWorkflowBenchmark(options: WorkflowBenchOptions): Promise<WorkflowBenchReport> {
  if (!options.cases.length) throw new Error('Workflow 基准评测至少需要 1 条用例')
  const suiteId = options.suiteId ?? `workflow-${options.workflow.id}`
  const suiteTitle = options.suiteTitle ?? `端到端 Workflow 基准 · ${options.workflow.title}`
  const repeats = options.repeats ?? 1
  const recipeKey = sha256(canonicalJson({
    workflow: { id: options.workflow.id, version: options.workflow.version, nodes: options.workflow.nodes.map((n) => ({ id: n.id, kind: n.kind, needs: n.needs })) },
    profiles: Object.fromEntries(Object.entries(options.profiles).map(([k, v]) => [k, { harness: v.harness, skills: v.skills }])),
    ...(options.config && Object.keys(options.config).length ? { config: options.config } : {}),
  })).slice(0, 16)

  const recall = options.lessons && createLessonRecall({ store: options.lessons.store, config: { ...options.lessons.config, holdoutPercent: 0 } })
  const lessons: LessonRecall | undefined = recall && { recall: recall.recall, record: async () => [] }

  const tempDirs: string[] = []
  const perTrialWfStats: Array<{ activeMs: number; waitMs: number; humanInterventions: number; loopIterations: number; hollow: boolean }> = []

  try {
    const run = await runEvalSuite(
      { id: suiteId, title: suiteTitle, kind: 'workflow', defaultRepeats: repeats, cases: options.cases },
      async (rawCase) => {
        const tc = rawCase as WorkflowBenchCase
        const projectDir = await mkdtemp(join(tmpdir(), 'meshonal-wf-bench-'))
        tempDirs.push(projectDir)

        if (tc.input.fixtureDir && (await fileExists(tc.input.fixtureDir))) {
          await cp(tc.input.fixtureDir, projectDir, { recursive: true })
        }
        for (const [relPath, content] of Object.entries(tc.input.fixtureFiles ?? {})) {
          const full = join(projectDir, assertArtifactPath(relPath))
          await assertNoSymlinks(projectDir, full)
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, content, 'utf8')
        }

        const stores = await initProject(projectDir, { name: `bench-${tc.id}` })
        Object.assign(stores.config, options.config)
        const reqId = tc.input.requirementId ?? 'REQ-001'
        await stores.workspaces.createRequirement({ id: reqId, title: tc.input.title })
        await stores.workspaces.writeArtifact({
          ref: { workspace: reqId, path: 'inputs/prd.md' },
          content: tc.input.prd,
          kind: 'input',
          author: { type: 'human', id: 'benchmark' },
          reason: '基准测试初始需求输入',
          title: tc.input.title,
        })

        const engine = createEngine(
          {
            stores,
            profiles: options.profiles,
            harnesses: options.harnesses,
            knowledge: [],
            ...options.runtime,
            lessons,
          },
          { autoApprove: options.autoApprove ?? true },
        )

        const state = await engine.start({
          workflow: options.workflow,
          requirementId: reqId,
          args: { ...(tc.input.args ?? {}), benchCaseId: tc.id },
        })

        const [events, snapshot, records, artifacts] = await Promise.all([
          stores.events.read(state.runId),
          stores.runs.getWorkflow(state.runId),
          loadRunGraph(stores, state.runId),
          stores.workspaces.listArtifacts(reqId),
        ])
        const execTrace = buildExecutionTrace(state, events, snapshot ?? {
          id: options.workflow.id, title: options.workflow.title, version: options.workflow.version, stages: options.workflow.stages, nodes: [],
        }, records)
        const trace = fromWorkflowTrace(execTrace, { recipeKey, workflowVersion: options.workflow.version })
        const evm = eventMetrics(events, state, snapshot)
        const hollow = execTrace.bottlenecks.some((b) => b.kind === 'hollow_execution')
        perTrialWfStats.push({
          activeMs: execTrace.activeMs,
          waitMs: execTrace.waitMs,
          humanInterventions: evm.humanInterventions,
          loopIterations: evm.loopIterations,
          hollow,
        })

        let outputText: string | undefined
        let outputError: string | undefined
        if (tc.input.outputPath) {
          const path = assertArtifactPath(tc.input.outputPath)
          const version = artifacts.find(a => a.path === path)?.versions.at(-1)
          if (state.status !== 'succeeded') outputError = `工作流未成功完成（${state.status}），无法确认交付产物`
          else if (version?.producedBy?.runId !== state.runId) outputError = `本次工作流没有交付指定产物 ${path}，请核对产物路径`
          else {
            const bytes = await stores.workspaces.readArtifact({ workspace: reqId, path, version: version.version })
            if (!bytes) outputError = `无法读取本次交付产物 ${path} v${version.version}`
            else {
              outputText = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
              trace.output = { path, version: version.version, sha256: version.sha256, text: outputText }
            }
          }
        }
        const artifactPaths = artifacts.map((a) => a.path).sort()
        const nodeStatuses = Object.fromEntries(Object.entries(state.nodes).map(([k, v]) => [k, v.status]))
        return {
          error: outputError,
          text: outputText ?? `${state.status}: ${Object.entries(nodeStatuses).map(([k, v]) => `${k}=${v}`).join(', ')}`,
          structured: {
            runId: state.runId,
            runStatus: state.status,
            nodeStatuses,
            artifactPaths,
            bottlenecks: execTrace.bottlenecks.map((b) => b.kind),
            humanInterventions: evm.humanInterventions,
            loopIterations: evm.loopIterations,
            firstPassRate: evm.firstPassTotal ? evm.firstPassPassed / evm.firstPassTotal : undefined,
          },
          trace,
          cwd: projectDir,
        }
      },
      {
        repeats,
        concurrency: options.concurrency,
        targetLabel: options.targetLabel ?? `${options.workflow.id}@${options.workflow.version}`,
        targetRecipeKey: recipeKey,
        judge: options.judge,
        judgeModel: options.judgeModel,
        outDir: options.outDir,
      },
    )

    const count = Math.max(1, perTrialWfStats.length)
    const workflowMetrics: WorkflowBenchMetrics = {
      deliveryPassAt1: run.summary.passAt1.rate,
      deliveryPassPowK: run.summary.passPowK.rate,
      hollowRate: perTrialWfStats.filter((s) => s.hollow).length / count,
      avgActiveMs: Math.round(perTrialWfStats.reduce((s, r) => s + r.activeMs, 0) / count),
      avgWaitMs: Math.round(perTrialWfStats.reduce((s, r) => s + r.waitMs, 0) / count),
      avgHumanInterventions: Number((perTrialWfStats.reduce((s, r) => s + r.humanInterventions, 0) / count).toFixed(2)),
      avgLoopIterations: Number((perTrialWfStats.reduce((s, r) => s + r.loopIterations, 0) / count).toFixed(2)),
      avgTokens: run.summary.avgTokensPerTrial,
      totalCostUsd: Number((run.summary.totalUsage.costUsd ?? 0).toFixed(6)),
    }

    return { run, workflowMetrics }
  } finally {
    await Promise.allSettled(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  }
}
