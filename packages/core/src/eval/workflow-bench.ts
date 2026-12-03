import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentProfile, HarnessAdapter, WorkflowDefinition } from '../types.js'
import { createEngine } from '../engine/index.js'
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
  })).slice(0, 16)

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

        const artifactPaths = artifacts.map((a) => a.path).sort()
        const nodeStatuses = Object.fromEntries(Object.entries(state.nodes).map(([k, v]) => [k, v.status]))
        return {
          text: `${state.status}: ${Object.entries(nodeStatuses).map(([k, v]) => `${k}=${v}`).join(', ')}`,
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
