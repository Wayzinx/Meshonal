import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { EngineDeps } from '../interfaces.js'
import type { AgentProfile, HarnessEvent, HarnessRequest, HarnessSelector, Usage } from '../types.js'
import { executionAdapters } from '../engine/execution.js'
import { resolveHarnessSelector } from '../engine/selection.js'
import { addUsage } from '../insights/usage.js'
import { resolveSecret } from '../secrets/index.js'
import { assertNoSymlinks, fileExists, isEnoent } from '../store/fs-utils.js'
import { assertArtifactPath } from '../store/paths.js'
import { parseFrontmatter } from '../util/frontmatter.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { skillContentHash } from '../util/skill-hash.js'
import { estimateTokens } from '../util/tokens.js'
import { createSimpleTrace, type AgentTrace, type AgentTraceSpan } from './trace.js'
import type { RubricJudgeFn } from './graders.js'
import {
  compareSuiteRuns,
  loadSuiteCasesJsonl,
  runEvalSuite,
  type EvalSuiteCase,
  type EvalSuiteComparison,
  type EvalSuiteRun,
} from './suite.js'

export interface SkillTriggerCase {
  id: string
  query: string
  shouldTrigger: boolean
  tags?: string[]
  note?: string
}

export interface SkillTriggerResult {
  id: string
  query: string
  shouldTrigger: boolean
  triggered: boolean
  score: number
  correct: boolean
  reason?: string
}

export interface SkillTriggerReport {
  skillName: string
  total: number
  tp: number
  tn: number
  fp: number
  fn: number
  accuracy: number
  precision: number
  recall: number
  f1: number
  falseTriggerRate: number
  missedTriggerRate: number
  results: SkillTriggerResult[]
}

export type SkillTriggerMatcher = (
  skill: { name: string; description: string; keywords: string[]; body: string },
  query: string,
) => Promise<{ triggered: boolean; score: number; reason?: string }> | { triggered: boolean; score: number; reason?: string }

export interface SkillEvalOptions {
  skillName: string
  /** Web 套件可以使用上次实际运行作版本基线，无需再访问旧版目录。 */
  baselineRun?: EvalSuiteRun
  /** with_vs_without：无该技能 vs 挂载该技能；version_compare：旧技能目录 vs 新技能目录。 */
  mode?: 'with_vs_without' | 'version_compare'
  baselineSkillsDir?: string
  candidateSkillsDir?: string
  cases?: EvalSuiteCase[]
  triggerCases?: SkillTriggerCase[]
  triggerMatcher?: SkillTriggerMatcher
  role?: string
  harness?: HarnessSelector
  repeats?: number
  concurrency?: number
  judge?: RubricJudgeFn
  judgeModel?: string
  outDir?: string
  /** 允许在隔离临时目录执行（无 bwrap/docker 时本机开发/CI 使用，报告中显式标注）。 */
  allowLocalTemp?: boolean
}

export interface SkillEvalReport {
  skillName: string
  mode: 'with_vs_without' | 'version_compare'
  skillHash?: string
  isolation: 'sandbox' | 'local_temp' | 'simulated'
  trigger?: SkillTriggerReport
  baselineRun?: EvalSuiteRun
  candidateRun?: EvalSuiteRun
  comparison?: EvalSuiteComparison
  gain?: {
    passAt1Delta: number
    passPowKDelta: number
    scoreDelta: number
    tokenDeltaRatio?: number
    latencyDeltaRatio?: number
  }
  verdict: 'better' | 'worse' | 'same' | 'inconclusive'
}

const tokenize = (text: string): string[] => {
  const lower = text.toLowerCase()
  const latin = lower.match(/[a-z0-9_-]{2,}/g) ?? []
  const cjk = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  // 对中文词组补 2-gram，避免未分词时精确子串失配。
  const bigrams: string[] = []
  for (const seq of cjk) {
    bigrams.push(seq)
    for (let i = 0; i + 1 < seq.length; i++) bigrams.push(seq.slice(i, i + 2))
  }
  return [...new Set([...latin, ...bigrams])]
}

/** 零 Token 默认技能触发匹配器：结合技能名、关键词与描述的词袋重叠度判定。 */
export function defaultSkillTriggerMatcher(
  skill: { name: string; description: string; keywords: string[]; body: string },
  query: string,
): { triggered: boolean; score: number; reason: string } {
  const qLower = query.toLowerCase()
  if (qLower.includes(skill.name.toLowerCase())) {
    return { triggered: true, score: 1, reason: `直接提及技能名 ${skill.name}` }
  }
  const kwHits = skill.keywords.filter((kw) => kw.trim() && qLower.includes(kw.toLowerCase()))
  if (kwHits.length > 0) {
    return { triggered: true, score: Math.min(1, 0.7 + kwHits.length * 0.1), reason: `命中关键词：${kwHits.join('、')}` }
  }
  const qTokens = tokenize(query)
  const descTokens = new Set(tokenize(`${skill.name} ${skill.description} ${skill.keywords.join(' ')}`))
  const overlap = qTokens.filter((t) => descTokens.has(t))
  const score = qTokens.length ? overlap.length / Math.min(qTokens.length, 6) : 0
  const triggered = score >= 0.34 && overlap.length >= 2
  return {
    triggered,
    score: Math.min(1, Number(score.toFixed(3))),
    reason: overlap.length ? `词项重叠(${overlap.slice(0, 5).join(', ')})` : '无相关词项重叠',
  }
}

export async function readSkillMeta(skillDir: string, fallbackName: string): Promise<{ name: string; description: string; keywords: string[]; body: string }> {
  const mdPath = join(skillDir, 'SKILL.md')
  if (!(await fileExists(mdPath))) {
    return { name: fallbackName, description: '', keywords: [], body: '' }
  }
  const raw = await readFile(mdPath, 'utf8')
  const parsed = parseFrontmatter(raw)
  const data = parsed.data as Record<string, unknown>
  const rawKeywords = Array.isArray(data.keywords)
    ? data.keywords.map(String)
    : Array.isArray(data.tags)
      ? data.tags.map(String)
      : typeof data.triggers === 'string'
        ? data.triggers.split(/[,，\s]+/).filter(Boolean)
        : Array.isArray(data.triggers)
          ? data.triggers.map(String)
          : []
  return {
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : fallbackName,
    description: typeof data.description === 'string' ? data.description : '',
    keywords: rawKeywords,
    body: parsed.body.trim(),
  }
}

export async function loadSkillTriggersJsonl(filePath: string): Promise<SkillTriggerCase[]> {
  let raw: string
  try { raw = await readFile(filePath, 'utf8') }
  catch (error) { if (isEnoent(error)) return []; throw error }
  const rows: SkillTriggerCase[] = []
  for (const [idx, line] of raw.split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue
    const item = JSON.parse(trimmed) as SkillTriggerCase
    if (!item.id || typeof item.query !== 'string' || typeof item.shouldTrigger !== 'boolean') {
      throw new Error(`技能触发集 ${filePath}:${idx + 1} 缺少 id / query / shouldTrigger`)
    }
    rows.push(item)
  }
  return rows
}

/** 评测 Skill 触发准确率（正例必触发 + 负例不误触发）。 */
export async function evalSkillTrigger(
  skill: { name: string; description: string; keywords: string[]; body: string },
  cases: SkillTriggerCase[],
  matcher: SkillTriggerMatcher = defaultSkillTriggerMatcher,
): Promise<SkillTriggerReport> {
  let tp = 0, tn = 0, fp = 0, fn = 0
  const results: SkillTriggerResult[] = []
  for (const c of cases) {
    const res = await matcher(skill, c.query)
    const correct = res.triggered === c.shouldTrigger
    if (c.shouldTrigger && res.triggered) tp++
    else if (!c.shouldTrigger && !res.triggered) tn++
    else if (!c.shouldTrigger && res.triggered) fp++
    else fn++
    results.push({ id: c.id, query: c.query, shouldTrigger: c.shouldTrigger, triggered: res.triggered, score: res.score, correct, reason: res.reason })
  }
  const total = cases.length
  const accuracy = total ? (tp + tn) / total : 0
  const precision = tp + fp ? tp / (tp + fp) : 1
  const recall = tp + fn ? tp / (tp + fn) : 1
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
  const falseTriggerRate = fp + tn ? fp / (fp + tn) : 0
  const missedTriggerRate = fn + tp ? fn / (fn + tp) : 0
  return { skillName: skill.name, total, tp, tn, fp, fn, accuracy, precision, recall, f1, falseTriggerRate, missedTriggerRate, results }
}

async function copySkillsExcept(srcRoot: string, destRoot: string, excludedSkill?: string): Promise<void> {
  if (!(await fileExists(srcRoot))) return
  await mkdir(destRoot, { recursive: true })
  for (const entry of await readdir(srcRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === excludedSkill) continue
    await cp(join(srcRoot, entry.name), join(destRoot, entry.name), { recursive: true })
  }
}

/**
 * 在隔离临时目录内执行单次 Skill 评测 trial，采集完整 HarnessEvent 形成统一 AgentTrace。
 */
async function executeSkillTrial(
  deps: EngineDeps,
  options: {
    skillName: string
    skillsDir?: string
    excludeSkill?: string
    profile: AgentProfile
    selector: HarnessSelector
    testCase: EvalSuiteCase
    isolation: 'sandbox' | 'local_temp' | 'simulated'
    recipeKey: string
  },
): Promise<{ text: string; structured: Record<string, unknown>; trace: AgentTrace; cwd: string; cleanup: () => Promise<void> }> {
  const workRoot = await mkdtemp(join(tmpdir(), 'meshonal-skill-eval-'))
  const workdir = join(workRoot, 'work')
  const stagedSkills = join(workRoot, 'skills')
  await mkdir(workdir, { recursive: true })

  // 写入用例声明的冻结输入文件
  const files = options.testCase.input.files as Record<string, string> | undefined
  if (files && typeof files === 'object') {
    for (const [relPath, content] of Object.entries(files)) {
      const target = join(workdir, assertArtifactPath(relPath))
      await assertNoSymlinks(workdir, target)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, 'utf8')
    }
  }

  const adapters = await executionAdapters()
  const { harness, model, provider, modelConfig, pairing } = resolveHarnessSelector(options.selector, deps.stores.config, deps.harnesses, deps.bridge)
  let syncedSkillNames: string[] = []
  if (options.skillsDir && (await fileExists(options.skillsDir))) {
    await copySkillsExcept(options.skillsDir, stagedSkills, options.excludeSkill)
    const synced = await adapters.syncSkills({ skillsDir: stagedSkills, targetRoot: workdir, harness: harness.id })
    syncedSkillNames = Array.isArray(synced) ? synced.map((s: { name?: string }) => String(s.name ?? '')) : []
  }

  let sandbox: import('../types.js').Sandbox | undefined
  let route: Awaited<ReturnType<NonNullable<EngineDeps['bridge']>['open']>> | undefined
  const startedAt = new Date().toISOString()
  const began = Date.now()
  const spans: AgentTraceSpan[] = []
  let usage: Usage = { inputTokens: 0, outputTokens: 0 }
  let hasUsage = false

  try {
    if (options.isolation === 'sandbox') {
      const providerImpl = deps.sandbox ?? await adapters.selectSandboxProvider(deps.stores.config.sandbox)
      sandbox = await providerImpl.create({
        workdir,
        mounts: [{ source: workdir, target: workdir, mode: 'rw' }],
        network: 'none',
        image: deps.stores.config.sandbox?.image,
        limits: { timeoutMs: 120_000 },
      })
    }

    const prompt = String(options.testCase.input.prompt ?? options.testCase.input.text ?? options.testCase.title)
    const env: Record<string, string> = {
      MESHONAL_ROLE: options.profile.role,
      MESHONAL_EVAL_SKILL: options.skillName,
      MESHONAL_EVAL_WITH_SKILL: syncedSkillNames.includes(options.skillName) ? '1' : '0',
      MESHONAL_WORKSPACE: workdir,
    }
    const apiKey = pairing?.mode !== 'bridge' && provider?.apiKeyEnv ? resolveSecret(provider.apiKeyEnv) : undefined
    if (provider?.apiKeyEnv && apiKey) env[provider.apiKeyEnv] = apiKey

    const req: HarnessRequest = {
      cwd: workdir,
      prompt,
      systemAppend: options.profile.instructions,
      model,
      modelConfig,
      provider,
      effort: options.selector.effort,
      tools: { writeScope: ['**'], allowBash: true },
      sandbox,
      env,
      timeoutMs: 120_000,
      signal: AbortSignal.timeout(120_000),
    }
    if (pairing?.mode === 'bridge') {
      route = await deps.bridge!.open(provider!, pairing.protocol!, { model, signal: req.signal, privacy: deps.stores.config.bridge?.privacy })
      req.provider = route.provider
      Object.assign(env, route.env)
    }

    const result = await harness.run(req, (event: HarnessEvent) => {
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
    if (!hasUsage) {
      usage = { inputTokens: estimateTokens(prompt), outputTokens: estimateTokens(result.finalText) }
    }
    spans.unshift({
      id: `llm:skill:${options.skillName}`,
      kind: 'llm',
      name: `${options.profile.role}@${harness.id}`,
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
      source: 'skill',
      name: `skill:${options.skillName}/${options.testCase.id}`,
      status: result.ok ? 'ok' : 'error',
      startedAt,
      endedAt,
      durationMs,
      recipeKey: options.recipeKey,
      model,
      harness: harness.id,
      usage,
      spans,
      bottlenecks: result.ok ? [] : [{ kind: 'node_failed', severity: 'critical', summary: result.error ?? '技能回放失败' }],
      input: options.testCase.input,
      output: { text: result.finalText, structured: result.structured, syncedSkills: syncedSkillNames },
      metadata: { skillName: options.skillName, withSkill: syncedSkillNames.includes(options.skillName), isolation: options.isolation },
    })

    return {
      text: result.finalText,
      structured: {
        ok: result.ok,
        structured: result.structured,
        syncedSkills: syncedSkillNames,
        withSkill: syncedSkillNames.includes(options.skillName),
        text: result.finalText,
      },
      trace,
      cwd: workdir,
      cleanup: async () => {
        try { await route?.close() } finally {
          try { await sandbox?.dispose() } finally { await rm(workRoot, { recursive: true, force: true }) }
        }
      },
    }
  } catch (error) {
    try { await route?.close() } finally {
      try { await sandbox?.dispose() } finally { await rm(workRoot, { recursive: true, force: true }) }
    }
    throw error
  }
}

/**
 * Skill 评测主入口：支持触发正/负例评测 + 有无 Skill（或 v1 vs v2）配对效果增益对比。
 */
export async function runSkillEval(deps: EngineDeps, options: SkillEvalOptions): Promise<SkillEvalReport> {
  const mode = options.mode ?? 'with_vs_without'
  const candidateSkillsDir = options.candidateSkillsDir ?? deps.skillsDir ?? deps.stores.paths.skills
  const skillDir = join(candidateSkillsDir, options.skillName)
  const meta = await readSkillMeta(skillDir, options.skillName)
  const skillHash = (await fileExists(skillDir)) ? await skillContentHash(skillDir) : undefined

  const triggerCases = options.triggerCases ?? await loadSkillTriggersJsonl(join(skillDir, 'evals', 'triggers.jsonl'))
  const trigger = triggerCases.length ? await evalSkillTrigger(meta, triggerCases, options.triggerMatcher) : undefined

  const suiteCases = options.cases ?? await loadSuiteCasesJsonl(join(skillDir, 'evals', 'cases.jsonl'))
  const roleName = options.role ?? Object.keys(deps.profiles)[0] ?? 'dev'
  const profile: AgentProfile = deps.profiles[roleName] ?? {
    role: roleName, title: roleName, description: '', instructions: '', harness: { harness: 'mock' }, skills: [options.skillName], writeScope: ['**'],
  }
  const selector = options.harness ?? profile.harness
  const { harness, model } = resolveHarnessSelector(selector, deps.stores.config, deps.harnesses, deps.bridge)

  let isolation: SkillEvalReport['isolation']
  if (harness.id === 'mock') {
    isolation = 'simulated'
  } else {
    const adapters = await executionAdapters()
    const provider = deps.sandbox ?? await adapters.selectSandboxProvider(deps.stores.config.sandbox)
    const ready = await provider.available()
    if (ready.ok && ['bwrap', 'docker'].includes(provider.id) && harness.capabilities?.sandbox) {
      isolation = 'sandbox'
    } else if (options.allowLocalTemp) {
      isolation = 'local_temp'
    } else {
      throw new Error('Skill 效果评测需要 bwrap / docker 沙箱，或在本地显式传 allowLocalTemp=true 以隔离临时目录运行')
    }
  }

  if (!suiteCases.length) {
    const verdict = trigger ? (trigger.f1 >= 0.85 && trigger.falseTriggerRate <= 0.1 ? 'better' : 'worse') : 'inconclusive'
    return { skillName: options.skillName, mode, skillHash, isolation, trigger, verdict }
  }

  const repeats = options.repeats ?? 1
  // 为保证 L1 command 校验运行时 workdir 尚未清理，统一在本次套件全部 trial 结束后清理临时目录。
  const tempCleanups: Array<() => Promise<void>> = []
  const runVariantSafe = async (variant: { label: string; skillsDir?: string; excludeSkill?: string; recipeTag: string; subOutDir?: string }) => {
    const recipeKey = sha256(canonicalJson({ skill: options.skillName, variant: variant.recipeTag, skillHash, harness: harness.id, model })).slice(0, 16)
    return runEvalSuite(
      { id: `skill-${options.skillName}`, title: `技能评测 · ${options.skillName}`, kind: 'skill', defaultRepeats: repeats, cases: suiteCases },
      async (testCase) => {
        const exec = await executeSkillTrial(deps, {
          skillName: options.skillName,
          skillsDir: variant.skillsDir,
          excludeSkill: variant.excludeSkill,
          profile,
          selector,
          testCase,
          isolation,
          recipeKey,
        })
        tempCleanups.push(exec.cleanup)
        return { text: exec.text, structured: exec.structured, trace: exec.trace, cwd: exec.cwd, error: exec.trace.status === 'error' ? exec.trace.bottlenecks[0]?.summary || '技能执行失败，无法判定输出' : undefined }
      },
      {
        repeats,
        concurrency: options.concurrency,
        targetLabel: variant.label,
        targetRecipeKey: recipeKey,
        judge: options.judge,
        judgeModel: options.judgeModel,
        outDir: variant.subOutDir,
      },
    )
  }

  try {
    const baselineSkills = mode === 'version_compare' ? options.baselineSkillsDir : candidateSkillsDir
    const previous = mode === 'version_compare' ? options.baselineRun : undefined
    if (mode === 'version_compare' && !previous && (!baselineSkills || !await fileExists(join(baselineSkills, options.skillName, 'SKILL.md')))) {
      throw new Error('新旧版本对比需要历史技能评测或旧版技能目录，请先运行一次有无技能对比')
    }
    const baselineRun = previous ?? await runVariantSafe({
      label: mode === 'with_vs_without' ? `without:${options.skillName}` : `baseline:${options.skillName}`,
      skillsDir: baselineSkills,
      excludeSkill: mode === 'with_vs_without' ? options.skillName : undefined,
      recipeTag: mode === 'with_vs_without' ? 'without' : 'baseline',
      subOutDir: options.outDir ? join(options.outDir, `skill-${options.skillName}-baseline`) : undefined,
    })
    const candidateRun = await runVariantSafe({
      label: mode === 'with_vs_without' ? `with:${options.skillName}` : `candidate:${options.skillName}`,
      skillsDir: candidateSkillsDir,
      recipeTag: mode === 'with_vs_without' ? 'with' : 'candidate',
      subOutDir: options.outDir ? join(options.outDir, `skill-${options.skillName}`) : undefined,
    })
    const comparison = compareSuiteRuns(baselineRun, candidateRun)
    const gain = {
      passAt1Delta: comparison.passAt1Delta,
      passPowKDelta: comparison.passPowKDelta,
      scoreDelta: comparison.meanScoreDelta,
      tokenDeltaRatio: comparison.tokenDeltaRatio,
      latencyDeltaRatio: comparison.latencyDeltaRatio,
    }
    return {
      skillName: options.skillName,
      mode,
      skillHash,
      isolation,
      trigger,
      baselineRun,
      candidateRun,
      comparison,
      gain: comparison.incomparableReason ? undefined : gain,
      verdict: comparison.verdict,
    }
  } finally {
    await Promise.allSettled(tempCleanups.map((fn) => fn()))
  }
}
