import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import type { EngineDeps } from '../interfaces.js'
import type { AgentProfile, EvalVariant, HarnessEvent, HarnessRequest, HarnessSelector, Usage } from '../types.js'
import { executionAdapters } from '../engine/execution.js'
import { resolveHarnessSelector } from '../engine/selection.js'
import { addUsage } from '../insights/usage.js'
import { resolveSecret } from '../secrets/index.js'
import { assertNoSymlinks, fileExists } from '../store/fs-utils.js'
import { assertArtifactPath } from '../store/paths.js'
import { sha256 } from '../util/hash.js'
import { estimateTokens } from '../util/tokens.js'
import { freezeEvalCandidate, protectCandidate, verifyCandidate, type EvalCandidate } from './candidates.js'
import { candidateProfile } from './replay.js'
import { createSimpleTrace, type AgentTrace, type AgentTraceSpan } from './trace.js'
import type { RubricJudgeFn } from './graders.js'
import {
  compareSuiteRuns,
  runEvalSuite,
  type EvalSuiteCase,
  type EvalSuiteComparison,
  type EvalSuiteRun,
} from './suite.js'

export interface NodeSandboxCase extends EvalSuiteCase {
  /** 冻结的输入文件（相对工作目录路径 → 文件内容）。 */
  frozenFiles?: Record<string, string>
  /** 可选的代码仓夹具目录：每次 trial 复制进独立临时目录，绝不改动原仓库。 */
  repoFixtureDir?: string
}

export interface NodeSandboxEvalOptions {
  targetId: string
  role: string
  cases: NodeSandboxCase[]
  baseline?: EvalVariant
  candidate: EvalVariant
  defaultHarness?: HarnessSelector
  repeats?: number
  concurrency?: number
  judge?: RubricJudgeFn
  judgeModel?: string
  outDir?: string
  /** 允许在隔离临时目录执行写型节点（无 bwrap/docker 时本机开发使用，报告中显式标注 local_temp）。 */
  allowLocalTemp?: boolean
}

export interface NodeSandboxEvalReport {
  targetId: string
  role: string
  isolation: 'sandbox' | 'local_temp' | 'simulated'
  candidates: { baseline: string; candidate: string }
  baselineRun: EvalSuiteRun
  candidateRun: EvalSuiteRun
  comparison: EvalSuiteComparison
}

async function snapshotDirHashes(root: string, base = root, out = new Map<string, string>()): Promise<Map<string, string>> {
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.agents' || entry.name === '.claude') continue
    const full = join(root, entry.name)
    if (entry.isDirectory()) await snapshotDirHashes(full, base, out)
    else if (entry.isFile()) out.set(relative(base, full).replace(/\\/g, '/'), sha256(await readFile(full)))
  }
  return out
}

async function provisionCandidateSkills(candidate: EvalCandidate, workdir: string, harnessId: string): Promise<void> {
  if (!candidate.variant.skillsDir || !(await fileExists(candidate.variant.skillsDir))) return
  const adapters = await executionAdapters()
  const staging = await mkdtemp(join(tmpdir(), 'meshonal-node-replay-skills-'))
  try {
    await cp(candidate.variant.skillsDir, staging, { recursive: true })
    await protectCandidate(staging, true)
    await adapters.syncSkills({ skillsDir: staging, targetRoot: workdir, harness: harnessId })
  } finally {
    await protectCandidate(staging, true).catch(() => {})
    await rm(staging, { recursive: true, force: true })
  }
}

/**
 * 写型/生产型单节点沙箱回放评测（docs/design/34 P1）：
 * 支持 dev / pm / architect / test-designer / automation / judge / planner 等任意生产角色，
 * 每次 trial 均在独立临时工作区 + 不可变候选包中运行，通过三层混合 Grader（命令单测 + 轨迹断言 + Rubric）打分并配对比较。
 */
export async function runNodeSandboxEval(deps: EngineDeps, options: NodeSandboxEvalOptions): Promise<NodeSandboxEvalReport> {
  if (!options.cases.length) throw new Error('写型节点回放必须提供至少 1 条用例')
  const baselineVariant: EvalVariant = options.baseline ?? { id: 'baseline', label: '当前配方' }
  const candidateVariant: EvalVariant = options.candidate
  const [baseCandidate, candCandidate] = await Promise.all([
    freezeEvalCandidate(deps, baselineVariant),
    freezeEvalCandidate(deps, candidateVariant),
  ])

  const resolveVariantPlan = async (candidate: EvalCandidate) => {
    const profile: AgentProfile = await candidateProfile(candidate, options.role).catch(() => ({
      role: options.role,
      title: options.role,
      description: '',
      instructions: '',
      harness: options.defaultHarness ?? { harness: 'mock' },
      skills: [],
      writeScope: ['**'],
    }))
    const selector = candidate.variant.harness ?? options.defaultHarness ?? profile.harness
    const resolved = resolveHarnessSelector(selector, deps.stores.config, deps.harnesses, deps.bridge)
    return { candidate, profile, selector, resolved }
  }

  const basePlan = await resolveVariantPlan(baseCandidate)
  const candPlan = await resolveVariantPlan(candCandidate)

  // 前置隔离检查：必须满足 bwrap/docker 沙箱、mock 模拟或显式 allowLocalTemp。
  let isolation: NodeSandboxEvalReport['isolation'] = 'sandbox'
  const plans = [basePlan, candPlan]
  if (plans.every((p) => p.resolved.harness.id === 'mock')) {
    isolation = 'simulated'
  } else {
    const adapters = await executionAdapters()
    const provider = deps.sandbox ?? await adapters.selectSandboxProvider(deps.stores.config.sandbox)
    const ready = await provider.available()
    const sandboxReady = ready.ok && ['bwrap', 'docker'].includes(provider.id) && plans.every((p) => p.resolved.harness.capabilities?.sandbox)
    if (sandboxReady) isolation = 'sandbox'
    else if (options.allowLocalTemp) isolation = 'local_temp'
    else throw new Error('写型节点回放需要 bwrap / docker 沙箱，或在本地显式传 allowLocalTemp=true 以独立临时工作区隔离运行')
  }

  const repeats = options.repeats ?? 1
  const cleanups: Array<() => Promise<void>> = []

  const runForPlan = async (plan: typeof basePlan, subOutDir?: string): Promise<EvalSuiteRun> => {
    return runEvalSuite(
      { id: `node-${options.targetId.replace(/[^a-zA-Z0-9_-]/g, '_')}`, title: `写型节点回放 · ${options.targetId}`, kind: 'node', defaultRepeats: repeats, cases: options.cases },
      async (rawCase) => {
        const testCase = rawCase as NodeSandboxCase
        await verifyCandidate(plan.candidate)
        const workdir = await mkdtemp(join(tmpdir(), 'meshonal-node-replay-'))
        let sandbox: import('../types.js').Sandbox | undefined
        let route: Awaited<ReturnType<NonNullable<EngineDeps['bridge']>['open']>> | undefined
        cleanups.push(async () => {
          try { await route?.close() } finally {
            try { await sandbox?.dispose() } finally { await rm(workdir, { recursive: true, force: true }) }
          }
        })

        if (testCase.repoFixtureDir && (await fileExists(testCase.repoFixtureDir))) {
          await cp(testCase.repoFixtureDir, workdir, { recursive: true })
        }
        for (const [relPath, content] of Object.entries(testCase.frozenFiles ?? {})) {
          const full = join(workdir, assertArtifactPath(relPath))
          await assertNoSymlinks(workdir, full)
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, content, 'utf8')
        }
        await provisionCandidateSkills(plan.candidate, workdir, plan.resolved.harness.id)

        const beforeHashes = await snapshotDirHashes(workdir)
        if (isolation === 'sandbox') {
          const adapters = await executionAdapters()
          const provider = deps.sandbox ?? await adapters.selectSandboxProvider(deps.stores.config.sandbox)
          sandbox = await provider.create({
            workdir,
            mounts: [{ source: workdir, target: workdir, mode: 'rw' }],
            network: 'none',
            image: deps.stores.config.sandbox?.image,
            limits: { timeoutMs: 180_000 },
          })
        }

        const customPrompt = plan.candidate.variant.promptFile ? await readFile(plan.candidate.variant.promptFile, 'utf8') : undefined
        const prompt = customPrompt
          ? `${customPrompt}\n\n${String(testCase.input.prompt ?? testCase.input.text ?? '')}`.trim()
          : String(testCase.input.prompt ?? testCase.input.text ?? testCase.title)
        const { harness, model, provider, modelConfig, pairing } = plan.resolved
        const env: Record<string, string> = {
          MESHONAL_ROLE: plan.profile.role,
          MESHONAL_NODE: options.targetId,
          MESHONAL_WORKSPACE: workdir,
          MESHONAL_EVAL_VARIANT: plan.candidate.variant.id,
        }
        const apiKey = pairing?.mode !== 'bridge' && provider?.apiKeyEnv ? resolveSecret(provider.apiKeyEnv) : undefined
        if (provider?.apiKeyEnv && apiKey) env[provider.apiKeyEnv] = apiKey

        const request: HarnessRequest = {
          cwd: workdir,
          prompt,
          systemAppend: plan.profile.instructions,
          model,
          modelConfig,
          provider,
          effort: plan.selector.effort,
          tools: { writeScope: plan.profile.writeScope ?? ['**'], allowBash: plan.profile.allowBash ?? true },
          sandbox,
          env,
          timeoutMs: 180_000,
          signal: AbortSignal.timeout(180_000),
        }
        if (pairing?.mode === 'bridge') {
          route = await deps.bridge!.open(provider!, pairing.protocol!, { model, signal: request.signal, privacy: deps.stores.config.bridge?.privacy })
          request.provider = route.provider
          Object.assign(env, route.env)
        }

        const startedAt = new Date().toISOString()
        const began = Date.now()
        const spans: AgentTraceSpan[] = []
        let usage: Usage = { inputTokens: 0, outputTokens: 0 }
        let hasUsage = false
        const result = await harness.run(request, (event: HarnessEvent) => {
          const now = new Date().toISOString()
          if (event.type === 'usage') {
            usage = addUsage(usage, event.usage)
            hasUsage = true
          } else if (event.type === 'tool_call' && event.phase !== 'start') {
            spans.push({
              id: `tool:${event.callId ?? spans.length}`,
              kind: 'tool',
              name: event.tool,
              status: event.ok === true ? 'ok' : event.ok === false ? 'error' : 'unknown',
              startedAt: now,
              endedAt: now,
              durationMs: event.durationMs,
              input: event.input,
              output: event.output,
              error: event.ok === false ? event.output : undefined,
            })
          }
        })
        if (result.usage) {
          usage = result.usage
          hasUsage = true
        }
        const endedAt = new Date().toISOString()
        const durationMs = Date.now() - began
        if (!hasUsage) usage = { inputTokens: estimateTokens(prompt), outputTokens: estimateTokens(result.finalText) }

        const afterHashes = await snapshotDirHashes(workdir)
        const changedFiles: string[] = []
        const deletedFiles: string[] = []
        for (const [path, hash] of afterHashes) {
          if (beforeHashes.get(path) !== hash) changedFiles.push(path)
        }
        for (const path of beforeHashes.keys()) {
          if (!afterHashes.has(path)) deletedFiles.push(path)
        }
        changedFiles.sort()
        deletedFiles.sort()

        spans.unshift({
          id: `llm:node:${options.targetId}`,
          kind: 'llm',
          name: `${plan.profile.role}@${harness.id}`,
          status: result.ok ? 'ok' : 'error',
          startedAt,
          endedAt,
          durationMs,
          model,
          harness: harness.id,
          usage,
          output: result.finalText.slice(0, 400),
          error: result.error,
        })

        const trace = createSimpleTrace({
          source: 'node',
          name: `${options.targetId}/${testCase.id}`,
          status: result.ok ? 'ok' : 'error',
          startedAt,
          endedAt,
          durationMs,
          recipeKey: plan.candidate.id.slice(0, 16),
          model,
          harness: harness.id,
          usage,
          spans,
          bottlenecks: result.ok ? [] : [{ kind: 'node_failed', severity: 'critical', summary: result.error ?? '节点执行失败' }],
          input: testCase.input,
          output: { text: result.finalText, changedFiles, deletedFiles },
          metadata: { variant: plan.candidate.variant.id, candidateId: plan.candidate.id, isolation },
        })

        return {
          error: result.ok ? undefined : result.error || '节点执行失败，无法判定输出',
          text: result.finalText,
          structured: {
            ok: result.ok,
            text: result.finalText,
            structured: result.structured,
            changedFiles,
            deletedFiles,
          },
          trace,
          cwd: workdir,
        }
      },
      {
        repeats,
        concurrency: options.concurrency,
        targetLabel: plan.candidate.variant.label,
        targetRecipeKey: plan.candidate.id.slice(0, 16),
        judge: options.judge,
        judgeModel: options.judgeModel,
        outDir: subOutDir,
      },
    )
  }

  try {
    const baselineRun = await runForPlan(basePlan, options.outDir ? join(options.outDir, 'baseline') : undefined)
    const candidateRun = await runForPlan(candPlan, options.outDir ? join(options.outDir, 'candidate') : undefined)
    const comparison = compareSuiteRuns(baselineRun, candidateRun)
    return {
      targetId: options.targetId,
      role: options.role,
      isolation,
      candidates: { baseline: baseCandidate.id, candidate: candCandidate.id },
      baselineRun,
      candidateRun,
      comparison,
    }
  } finally {
    await Promise.allSettled(cleanups.map((fn) => fn()))
  }
}
