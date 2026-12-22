import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Usage } from '../types.js'
import { schemaErrors } from '../engine/schema.js'
import { addUsage } from '../insights/usage.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import type { AgentTrace } from './trace.js'

const execFileAsync = promisify(execFile)

export type GraderLayer = 'deterministic' | 'trajectory' | 'rubric'
export type GradeOutcome = 'pass' | 'fail' | 'insufficient'
export type GraderScope = 'output' | 'trajectory'

export type FieldAssertOp =
  | 'exists'
  | 'not_exists'
  | 'equals'
  | 'not_equals'
  | 'includes'
  | 'not_includes'
  | 'gte'
  | 'lte'
  | 'length_gte'
  | 'length_lte'
  | 'matches'
  | 'some_match'
  | 'none_match'

export type DeterministicCheck =
  | { kind: 'text_match'; id?: string; description?: string; pattern: string; flags?: string; negate?: boolean; hard?: boolean }
  | { kind: 'includes'; id?: string; description?: string; value: string; negate?: boolean; caseInsensitive?: boolean; hard?: boolean }
  | { kind: 'max_length'; id?: string; description?: string; max: number; hard?: boolean }
  | { kind: 'min_length'; id?: string; description?: string; min: number; hard?: boolean }
  | { kind: 'json_schema'; id?: string; description?: string; schema: Record<string, unknown>; path?: string; hard?: boolean }
  | { kind: 'field_assert'; id?: string; description?: string; path: string; op: FieldAssertOp; value?: unknown; hard?: boolean }
  | { kind: 'command'; id?: string; description?: string; command: string; args?: string[]; timeoutMs?: number; hard?: boolean }

export type TrajectoryCheck =
  | { kind: 'must_call_tools'; id?: string; description?: string; tools: string[]; requireOk?: boolean; hard?: boolean }
  | { kind: 'forbid_tools'; id?: string; description?: string; tools: string[]; hard?: boolean }
  | { kind: 'max_tool_calls'; id?: string; description?: string; max: number; hard?: boolean }
  | { kind: 'max_tool_errors'; id?: string; description?: string; max: number; hard?: boolean }
  | { kind: 'max_llm_turns'; id?: string; description?: string; max: number; hard?: boolean }
  | { kind: 'max_tokens'; id?: string; description?: string; max: number; hard?: boolean }
  | { kind: 'max_duration_ms'; id?: string; description?: string; max: number; hard?: boolean }
  | { kind: 'no_bottlenecks'; id?: string; description?: string; kinds?: string[]; hard?: boolean }

export interface RubricDimension {
  id: string
  name: string
  weight: number
  criteria: string
}

export interface RubricCheck {
  id?: string
  description?: string
  dimensions: RubricDimension[]
  /** 0–100，综合加权分须 >= threshold 才通过。 */
  threshold: number
  instructions?: string
  hard?: boolean
}

export interface HybridGraderSpec {
  /** 过程专测不验证输出。回流用例默认要求补充输出断言，只有显式指定 trajectory 才可仅查过程。 */
  scope?: GraderScope
  deterministic?: DeterministicCheck[]
  trajectory?: TrajectoryCheck[]
  rubric?: RubricCheck
  /** 默认在 L1/L2 任一硬性检查失败时短路跳过 L3 语义裁判，节省成本。 */
  runJudgeOnFail?: boolean
}

export interface GraderCheckOutcome {
  id: string
  layer: GraderLayer
  kind: string
  outcome: GradeOutcome
  hard: boolean
  score?: number
  reason: string
  detail?: unknown
}

export interface GradeInput {
  text?: string
  structured?: unknown
  trace?: AgentTrace
  reference?: unknown
  caseInput?: unknown
}

export interface RubricJudgeResponse {
  outcome: GradeOutcome
  /** 0–100；若提供 dimensions 则按权重自动重算。 */
  score?: number
  reason: string
  dimensions?: Array<{ id: string; score: number; reason: string }>
  usage?: Usage
}

export type RubricJudgeFn = (request: {
  rubric: RubricCheck
  input: GradeInput
}) => Promise<RubricJudgeResponse>

export interface GradeResult {
  outcome: GradeOutcome
  scope?: GraderScope
  /** 0–100 综合分。 */
  score: number
  graderConfigHash: string
  judgeSkipped?: boolean
  layers: Record<GraderLayer, { total: number; passed: number; failed: number; insufficient: number }>
  checks: GraderCheckOutcome[]
  usage: Usage
  durationMs: number
}

/** 计算评分器配置版本指纹（双快照原则：锁定评判规则与裁判模型版本）。 */
export function graderConfigHash(spec: HybridGraderSpec, judgeModel?: string): string {
  return sha256(canonicalJson({ spec, judgeModel: judgeModel ?? null, version: 2 })).slice(0, 16)
}

const hardCheck = (check: { hard?: boolean }) => check.hard !== false
const hasOutputCheck = (spec: HybridGraderSpec) =>
  spec.deterministic?.some(hardCheck) || (spec.rubric && hardCheck(spec.rubric))

export function graderScope(spec: HybridGraderSpec): GraderScope {
  return spec.scope ?? (!hasOutputCheck(spec) && spec.trajectory?.some(hardCheck) ? 'trajectory' : 'output')
}

/** 回流时可以先保存待补充预期的用例，执行时仍须按完整规则检查。 */
export function graderIssue(spec: HybridGraderSpec, allowPendingOutput = false): string | undefined {
  if (spec.scope !== undefined && spec.scope !== 'output' && spec.scope !== 'trajectory') return '评分范围必须是 output 或 trajectory'
  const output = hasOutputCheck(spec)
  const trajectory = spec.trajectory?.some(hardCheck)
  if (!output && !trajectory) return '至少需要一条硬性断言，空规则或仅有软性评分无法判定通过'
  if (spec.scope === 'trajectory' && (!trajectory || output)) return '过程专测须包含硬性轨迹断言，含硬性输出断言时请选择输出评测'
  if (spec.scope === 'output' && !output && !allowPendingOutput) return '尚未验证输出，请补充硬性输出断言或明确选择仅评测过程'
  if (spec.rubric && (!spec.rubric.dimensions?.length || !Number.isFinite(spec.rubric.threshold) || spec.rubric.threshold < 0 || spec.rubric.threshold > 100)) {
    return '语义裁判必须有评分维度和 0–100 的通过阈值'
  }
  for (const check of spec.deterministic ?? []) {
    if (check.kind === 'includes' && (typeof check.value !== 'string' || !check.value.trim())) return '包含断言的预期文本不能为空'
    if (check.kind === 'text_match' && !check.pattern) return '匹配断言的正则表达式不能为空'
    if (check.kind === 'json_schema' && !Object.keys(check.schema ?? {}).length) return 'JSON Schema 不能为空'
    if (check.kind === 'command' && !check.command?.trim()) return '命令断言不能为空'
    if (check.kind === 'field_assert' && !['exists', 'not_exists'].includes(check.op) && check.value === undefined) return '字段断言缺少预期值'
  }
  for (const check of spec.trajectory ?? []) {
    if ((check.kind === 'must_call_tools' || check.kind === 'forbid_tools') && !check.tools?.length) return '工具断言须至少指定一个工具'
  }
}

export function insufficientGrade(spec: HybridGraderSpec, judgeModel: string | undefined, id: 'grader-requirement' | 'exec-error' | 'exec-exception', reason: string): GradeResult {
  return {
    scope: graderScope(spec),
    outcome: 'insufficient', score: 0, graderConfigHash: graderConfigHash(spec, judgeModel),
    layers: {
      deterministic: { total: 1, passed: 0, failed: 0, insufficient: 1 },
      trajectory: { total: 0, passed: 0, failed: 0, insufficient: 0 },
      rubric: { total: 0, passed: 0, failed: 0, insufficient: 0 },
    },
    checks: [{ id, layer: 'deterministic', kind: id === 'grader-requirement' ? 'grading' : 'execution', outcome: 'insufficient', hard: true, score: 0, reason }],
    usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 0,
  }
}

/**
 * 解析点路径，支持数组下标与通配 `[]` / `[*]`。
 * 例：`blocks[].type` 返回所有块的 type 数组，`proposals.0.risk` 返回首条提案的风险等级。
 */
export function resolveFieldPath(root: unknown, path: string): unknown {
  if (!path || path === '$') return root
  const normalized = path.replace(/^\$\.?/, '')
  const segments = normalized.split('.').filter(Boolean)

  const step = (current: unknown, index: number): unknown => {
    if (index >= segments.length) return current
    if (current === null || current === undefined) return undefined
    const raw = segments[index]!
    const wildcard = raw.endsWith('[]') || raw.endsWith('[*]')
    const key = wildcard ? raw.replace(/\[\*?\]$/, '') : raw
    const next = key === '' ? current : Array.isArray(current) && /^\d+$/.test(key)
      ? current[Number(key)]
      : typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined
    if (!wildcard) return step(next, index + 1)
    if (!Array.isArray(next)) return undefined
    return next.map((item) => step(item, index + 1))
  }
  return step(root, 0)
}

/** 部分对象子集匹配：expected 中的每个键值均须在 actual 中递归满足。 */
function subsetMatches(actual: unknown, expected: unknown): boolean {
  if (expected === actual) return true
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') return false
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every((item) => actual.some((candidate) => subsetMatches(candidate, item)))
  }
  return Object.entries(expected as Record<string, unknown>).every(([k, v]) =>
    subsetMatches((actual as Record<string, unknown>)[k], v),
  )
}

function evalFieldAssert(root: unknown, check: Extract<DeterministicCheck, { kind: 'field_assert' }>): { pass: boolean; reason: string } {
  const actual = resolveFieldPath(root, check.path)
  switch (check.op) {
    case 'exists': {
      const ok = actual !== undefined && actual !== null && (!Array.isArray(actual) || actual.some((x) => x !== undefined))
      return { pass: ok, reason: ok ? `${check.path} 存在` : `${check.path} 缺失` }
    }
    case 'not_exists': {
      const ok = actual === undefined || actual === null || (Array.isArray(actual) && actual.every((x) => x === undefined))
      return { pass: ok, reason: ok ? `${check.path} 不存在` : `${check.path} 不应存在，实际为 ${JSON.stringify(actual).slice(0, 120)}` }
    }
    case 'equals': {
      const ok = canonicalJson(actual) === canonicalJson(check.value)
      return { pass: ok, reason: ok ? `${check.path} 等于期望值` : `${check.path} 期望 ${JSON.stringify(check.value)}，实际 ${JSON.stringify(actual)}` }
    }
    case 'not_equals': {
      const ok = canonicalJson(actual) !== canonicalJson(check.value)
      return { pass: ok, reason: ok ? `${check.path} 不等于禁用值` : `${check.path} 不应等于 ${JSON.stringify(check.value)}` }
    }
    case 'includes': {
      const ok = typeof actual === 'string'
        ? actual.includes(String(check.value))
        : Array.isArray(actual)
          ? actual.some((item) => subsetMatches(item, check.value) || (typeof item === 'string' && item.includes(String(check.value))))
          : JSON.stringify(actual ?? '').includes(String(check.value))
      return { pass: ok, reason: ok ? `${check.path} 包含期望内容` : `${check.path} 未包含 ${JSON.stringify(check.value)}` }
    }
    case 'not_includes': {
      const ok = typeof actual === 'string'
        ? !actual.includes(String(check.value))
        : Array.isArray(actual)
          ? !actual.some((item) => subsetMatches(item, check.value) || (typeof item === 'string' && item.includes(String(check.value))))
          : !JSON.stringify(actual ?? '').includes(String(check.value))
      return { pass: ok, reason: ok ? `${check.path} 未包含禁用内容` : `${check.path} 包含禁用内容 ${JSON.stringify(check.value)}` }
    }
    case 'gte': {
      const ok = typeof actual === 'number' && actual >= Number(check.value)
      return { pass: ok, reason: ok ? `${check.path}=${actual} >= ${check.value}` : `${check.path}=${String(actual)} 小于 ${check.value}` }
    }
    case 'lte': {
      const ok = typeof actual === 'number' && actual <= Number(check.value)
      return { pass: ok, reason: ok ? `${check.path}=${actual} <= ${check.value}` : `${check.path}=${String(actual)} 大于 ${check.value}` }
    }
    case 'length_gte': {
      const len = typeof actual === 'string' || Array.isArray(actual) ? actual.length : -1
      const ok = len >= Number(check.value)
      return { pass: ok, reason: ok ? `${check.path} 长度 ${len} >= ${check.value}` : `${check.path} 长度 ${len} 小于 ${check.value}` }
    }
    case 'length_lte': {
      const len = typeof actual === 'string' || Array.isArray(actual) ? actual.length : Infinity
      const ok = len <= Number(check.value)
      return { pass: ok, reason: ok ? `${check.path} 长度 ${len} <= ${check.value}` : `${check.path} 长度 ${len} 超过 ${check.value}` }
    }
    case 'matches': {
      const re = new RegExp(String(check.value))
      const text = typeof actual === 'string' ? actual : JSON.stringify(actual ?? '')
      const ok = re.test(text)
      return { pass: ok, reason: ok ? `${check.path} 匹配 /${check.value}/` : `${check.path} 未匹配 /${check.value}/` }
    }
    case 'some_match': {
      const list = Array.isArray(actual) ? actual : []
      const ok = list.some((item) => subsetMatches(item, check.value))
      return { pass: ok, reason: ok ? `${check.path} 存在匹配项` : `${check.path} 无元素匹配 ${JSON.stringify(check.value)}` }
    }
    case 'none_match': {
      const list = Array.isArray(actual) ? actual : []
      const ok = !list.some((item) => subsetMatches(item, check.value))
      return { pass: ok, reason: ok ? `${check.path} 无命中禁用模式` : `${check.path} 命中禁用模式 ${JSON.stringify(check.value)}` }
    }
  }
}

async function runDeterministicCheck(
  input: GradeInput,
  check: DeterministicCheck,
  index: number,
  cwd?: string,
): Promise<GraderCheckOutcome> {
  const id = check.id ?? `det-${index + 1}-${check.kind}`
  const hard = check.hard !== false
  const text = input.text ?? ''
  const target = input.structured ?? input.trace?.output ?? { text }

  switch (check.kind) {
    case 'text_match': {
      const re = new RegExp(check.pattern, check.flags)
      const matched = re.test(text)
      const pass = check.negate ? !matched : matched
      return {
        id, layer: 'deterministic', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass
          ? (check.description ?? `${check.negate ? '未命中禁用' : '命中'}模式 /${check.pattern}/`)
          : `文本${check.negate ? '不应匹配' : '未匹配'} /${check.pattern}/`,
      }
    }
    case 'includes': {
      const hay = check.caseInsensitive ? text.toLowerCase() : text
      const needle = check.caseInsensitive ? check.value.toLowerCase() : check.value
      const found = hay.includes(needle)
      const pass = check.negate ? !found : found
      return {
        id, layer: 'deterministic', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass
          ? (check.description ?? `${check.negate ? '不包含' : '包含'}「${check.value}」`)
          : `文本${check.negate ? '不应包含' : '缺少'}「${check.value}」`,
      }
    }
    case 'max_length': {
      const len = [...text].length
      const pass = len <= check.max
      return {
        id, layer: 'deterministic', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `字数 ${len} <= ${check.max}` : `字数 ${len} 超过上限 ${check.max}`,
      }
    }
    case 'min_length': {
      const len = [...text].length
      const pass = len >= check.min
      return {
        id, layer: 'deterministic', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `字数 ${len} >= ${check.min}` : `字数 ${len} 低于下限 ${check.min}`,
      }
    }
    case 'json_schema': {
      const subject = check.path ? resolveFieldPath(target, check.path) : target
      const errors = schemaErrors(subject, check.schema)
      const pass = errors.length === 0
      return {
        id, layer: 'deterministic', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? (check.description ?? 'JSON Schema 校验通过') : errors.slice(0, 3).join('；'),
        detail: pass ? undefined : errors,
      }
    }
    case 'field_assert': {
      const res = evalFieldAssert(target, check)
      return {
        id, layer: 'deterministic', kind: check.kind, outcome: res.pass ? 'pass' : 'fail', hard, score: res.pass ? 100 : 0,
        reason: check.description && res.pass ? check.description : res.reason,
      }
    }
    case 'command': {
      if (!cwd) {
        return { id, layer: 'deterministic', kind: check.kind, outcome: 'insufficient', hard, score: 0, reason: '缺少执行目录 cwd，无法运行命令校验' }
      }
      try {
        const timeout = check.timeoutMs ?? 60_000
        const env = { PATH: process.env.PATH, HOME: cwd, LANG: process.env.LANG }
        const { stdout, stderr } = check.args
          ? await execFileAsync(check.command, check.args, { cwd, timeout, env })
          : await execFileAsync('/bin/sh', ['-c', check.command], { cwd, timeout, env })
        return {
          id, layer: 'deterministic', kind: check.kind, outcome: 'pass', hard, score: 100,
          reason: check.description ?? `命令退出码 0：${check.command}`,
          detail: { stdout: stdout.slice(0, 1000), stderr: stderr.slice(0, 1000) },
        }
      } catch (error) {
        const err = error as { code?: number | string; stderr?: string; stdout?: string; message?: string }
        return {
          id, layer: 'deterministic', kind: check.kind, outcome: 'fail', hard, score: 0,
          reason: `命令失败（${String(err.code ?? 'error')}）：${(err.stderr || err.stdout || err.message || '').trim().slice(0, 240)}`,
        }
      }
    }
  }
}

function runTrajectoryCheck(trace: AgentTrace | undefined, check: TrajectoryCheck, index: number): GraderCheckOutcome {
  const id = check.id ?? `traj-${index + 1}-${check.kind}`
  const hard = check.hard !== false
  if (!trace) {
    return { id, layer: 'trajectory', kind: check.kind, outcome: 'insufficient', hard, score: 0, reason: '缺少 AgentTrace，无法执行轨迹断言' }
  }
  const toolSpans = trace.spans.filter((s) => s.kind === 'tool')
  const llmSpans = trace.spans.filter((s) => s.kind === 'llm')

  switch (check.kind) {
    case 'must_call_tools': {
      const missing = check.tools.filter((name) => !toolSpans.some((s) => s.name === name && (check.requireOk ? s.status === 'ok' : true)))
      if (missing.length && check.requireOk && missing.every(name => toolSpans.some(s => s.name === name && (s.status === 'unknown' || s.status === 'running')))) {
        return { id, layer: 'trajectory', kind: check.kind, outcome: 'insufficient', hard, reason: `工具已调用，但没有成功回执：${missing.join(', ')}` }
      }
      const pass = missing.length === 0
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `已调用必选工具：${check.tools.join(', ')}` : `缺少必选工具调用：${missing.join(', ')}`,
      }
    }
    case 'forbid_tools': {
      const hit = check.tools.filter((name) => toolSpans.some((s) => s.name === name))
      const pass = hit.length === 0
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? '未触发禁用工具' : `调用了禁用工具：${hit.join(', ')}`,
      }
    }
    case 'max_tool_calls': {
      const count = toolSpans.length
      const pass = count <= check.max
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `工具调用 ${count} <= ${check.max}` : `工具调用 ${count} 超过上限 ${check.max}`,
      }
    }
    case 'max_tool_errors': {
      const errors = toolSpans.filter((s) => s.status === 'error').length
      const unknown = toolSpans.filter(s => s.status === 'unknown' || s.status === 'running').length
      if (errors <= check.max && errors + unknown > check.max) return { id, layer: 'trajectory', kind: check.kind, outcome: 'insufficient', hard, reason: `${unknown} 次工具调用未确认结果，无法核对错误上限` }
      const pass = errors <= check.max
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `工具错误 ${errors} <= ${check.max}` : `工具错误 ${errors} 超过上限 ${check.max}`,
      }
    }
    case 'max_llm_turns': {
      const turns = llmSpans.length
      const pass = turns <= check.max
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `模型回合 ${turns} <= ${check.max}` : `模型回合 ${turns} 超过上限 ${check.max}`,
      }
    }
    case 'max_tokens': {
      const total = trace.usage.inputTokens + trace.usage.outputTokens
      const pass = total <= check.max
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `Token 消耗 ${total} <= ${check.max}` : `Token 消耗 ${total} 超过上限 ${check.max}`,
      }
    }
    case 'max_duration_ms': {
      const pass = trace.durationMs <= check.max
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? `耗时 ${trace.durationMs}ms <= ${check.max}ms` : `耗时 ${trace.durationMs}ms 超过上限 ${check.max}ms`,
      }
    }
    case 'no_bottlenecks': {
      const wanted = check.kinds?.length ? new Set(check.kinds) : undefined
      const hits = trace.bottlenecks.filter((b) => (!wanted || wanted.has(b.kind)) && b.severity !== 'info')
      const pass = hits.length === 0
      return {
        id, layer: 'trajectory', kind: check.kind, outcome: pass ? 'pass' : 'fail', hard, score: pass ? 100 : 0,
        reason: pass ? '轨迹无阻塞级卡点' : `轨迹存在卡点：${hits.map((h) => `${h.kind}(${h.summary})`).join('；')}`,
      }
    }
  }
}

/**
 * 三层混合评分器入口：L1 确定性代码校验 → L2 轨迹过程断言 → L3 结构化语义裁判。
 * L1/L2 任一硬性检查失败时默认短路跳过 L3。
 */
export async function gradeOutput(
  input: GradeInput,
  spec: HybridGraderSpec,
  options: { cwd?: string; judge?: RubricJudgeFn; judgeModel?: string } = {},
): Promise<GradeResult> {
  const start = Date.now()
  const checks: GraderCheckOutcome[] = []
  let usage: Usage = { inputTokens: 0, outputTokens: 0 }

  const issue = graderIssue(spec)
  if (issue) return insufficientGrade(spec, options.judgeModel, 'grader-requirement', issue)

  for (const [index, check] of (spec.deterministic ?? []).entries()) {
    checks.push(await runDeterministicCheck(input, check, index, options.cwd))
  }
  for (const [index, check] of (spec.trajectory ?? []).entries()) {
    checks.push(runTrajectoryCheck(input.trace, check, index))
  }

  const hardBlocked = checks.some((c) => c.hard && c.outcome !== 'pass')
  let judgeSkipped = false

  if (spec.rubric) {
    const rubricId = spec.rubric.id ?? 'rubric-judge'
    const hard = spec.rubric.hard !== false
    if (hardBlocked && !spec.runJudgeOnFail) {
      judgeSkipped = true
    } else if (!options.judge) {
      checks.push({
        id: rubricId, layer: 'rubric', kind: 'rubric', outcome: 'insufficient', hard, score: 0,
        reason: '用例配置了 Rubric 语义裁判，但未提供 judge 执行器',
      })
    } else {
      try {
        const judged = await options.judge({ rubric: spec.rubric, input })
        if (judged.usage) usage = addUsage(usage, judged.usage)
        const totalWeight = spec.rubric.dimensions.reduce((s, d) => s + Math.max(0, d.weight), 0)
        let weightedScore = judged.score
        if (judged.dimensions?.length && totalWeight > 0) {
          weightedScore = spec.rubric.dimensions.reduce((sum, dim) => {
            const matched = judged.dimensions!.find((d) => d.id === dim.id)
            return sum + (matched?.score ?? 0) * dim.weight
          }, 0) / totalWeight
        }
        const finalScore = Math.max(0, Math.min(100, Math.round(weightedScore ?? (judged.outcome === 'pass' ? 100 : 0))))
        const hasReason = Boolean(judged.reason?.trim())
        const outcome: GradeOutcome = !hasReason || judged.outcome === 'insufficient'
          ? 'insufficient'
          : judged.outcome === 'pass' && finalScore >= spec.rubric.threshold ? 'pass' : 'fail'
        checks.push({
          id: rubricId,
          layer: 'rubric',
          kind: 'rubric',
          outcome,
          hard,
          score: finalScore,
          reason: hasReason ? judged.reason : '评委未提供判断证据',
          detail: judged.dimensions,
        })
      } catch (error) {
        checks.push({
          id: rubricId, layer: 'rubric', kind: 'rubric', outcome: 'insufficient', hard, score: 0,
          reason: `语义裁判执行异常：${error instanceof Error ? error.message : String(error)}`,
        })
      }
    }
  }

  const layers: GradeResult['layers'] = {
    deterministic: { total: 0, passed: 0, failed: 0, insufficient: 0 },
    trajectory: { total: 0, passed: 0, failed: 0, insufficient: 0 },
    rubric: { total: 0, passed: 0, failed: 0, insufficient: 0 },
  }
  for (const c of checks) {
    const bucket = layers[c.layer]
    bucket.total++
    if (c.outcome === 'pass') bucket.passed++
    else if (c.outcome === 'fail') bucket.failed++
    else bucket.insufficient++
  }

  const hardChecks = checks.filter((c) => c.hard)
  const outcome: GradeOutcome = hardChecks.some((c) => c.outcome === 'fail')
    ? 'fail'
    : hardChecks.some((c) => c.outcome === 'insufficient')
      ? 'insufficient'
      : 'pass'

  const scored = checks.filter((c) => c.score !== undefined)
  const score = scored.length
    ? Math.round(scored.reduce((sum, c) => sum + (c.score ?? 0), 0) / scored.length)
    : (outcome === 'pass' ? 100 : 0)

  return {
    scope: graderScope(spec),
    outcome,
    score,
    graderConfigHash: graderConfigHash(spec, options.judgeModel),
    ...(judgeSkipped ? { judgeSkipped: true } : {}),
    layers,
    checks,
    usage,
    durationMs: Date.now() - start,
  }
}
