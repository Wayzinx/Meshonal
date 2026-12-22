import type { EvalSuiteCase, EvalSuiteKind, HybridGraderSpec } from '@meshonal/core'

type Rule = NonNullable<HybridGraderSpec['deterministic']>[number]
function textRule(negate: boolean) {
  return (r: Rule): r is Extract<Rule, { kind: 'includes' }> =>
    r.kind === 'includes' && Boolean(r.negate) === negate && r.hard !== false
}

export function expectedText(spec: HybridGraderSpec, negate = false): string {
  return spec.deterministic?.find(textRule(negate))?.value ?? ''
}

// 只编辑第一条同方向的硬性文本检查，保留其他规则与自定义字段。
export function withExpectedText(spec: HybridGraderSpec, value: string, negate = false): HybridGraderSpec {
  const checks = [...(spec.deterministic ?? [])]
  const index = checks.findIndex(textRule(negate))
  if (index < 0 && value) checks.push({ kind: 'includes', value, ...(negate ? { negate: true } : {}) })
  else if (index >= 0 && !value) checks.splice(index, 1)
  else if (index >= 0) checks[index] = { ...checks[index] as Extract<Rule, { kind: 'includes' }>, value }
  return { ...spec, scope: 'output', deterministic: checks }
}

// 输入仅留在浏览器。只试验硬性文本包含规则，其他层仍需在真实运行中评分。
export function previewTextChecks(spec: HybridGraderSpec, sample: string) {
  const checks = (spec.deterministic ?? []).filter((rule): rule is Extract<Rule, { kind: 'includes' }> =>
    rule.kind === 'includes' && rule.hard !== false && typeof rule.value === 'string' && !!rule.value.trim())
  return checks.map(rule => {
    const hit = rule.caseInsensitive ? sample.toLowerCase().includes(rule.value.toLowerCase()) : sample.includes(rule.value)
    return { value: rule.value, negative: !!rule.negate, matched: sample.trim() ? (rule.negate ? !hit : hit) : undefined }
  })
}

export function needsWorkflowPrd(kind: EvalSuiteKind, input: Record<string, unknown>, source?: EvalSuiteCase['source']): boolean {
  return kind === 'workflow' && (source?.kind === 'trace' || !!source?.traceId) && (typeof input.prd !== 'string' || !input.prd.trim())
}

export function ruleCoverage(spec: HybridGraderSpec, source?: EvalSuiteCase['source']) {
  const output = !!spec.deterministic?.some((r) => r.hard !== false) || !!(spec.rubric && spec.rubric.hard !== false)
  const trajectory = !!spec.trajectory?.some((r) => r.hard !== false)
  const fromTrace = source?.kind === 'trace' || !!source?.traceId
  const processOnly = spec.scope === 'trajectory' || (!spec.scope && !fromTrace && !output && trajectory)
  const pending = !processOnly && !output
  return { output, trajectory, processOnly, pending }
}

export function parseRuleJson(json: string): HybridGraderSpec {
  const spec = JSON.parse(json)
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('规则必须是 JSON 对象')
  for (const key of ['deterministic', 'trajectory']) {
    const rules = spec[key]
    if (rules !== undefined && (!Array.isArray(rules) || rules.some((r) => !r || typeof r.kind !== 'string'))) {
      throw new Error(`${key} 需要填入检查规则数组，每条规则都要有 kind`)
    }
  }
  if (spec.rubric !== undefined && !Array.isArray(spec.rubric?.dimensions)) throw new Error('评委规则需要填写 dimensions 数组')
  if (spec.scope !== undefined && !['trajectory', 'output'].includes(spec.scope)) throw new Error('评测范围应为 output 或 trajectory')
  return spec
}

export function ruleIssue(spec: HybridGraderSpec, source?: EvalSuiteCase['source']): string | undefined {
  const { output, trajectory, processOnly, pending } = ruleCoverage(spec, source)
  if (!output && !trajectory) return '请填写期望输出，或添加至少一条硬性检查。空规则和仅供参考的软检查不能判定通过。'
  if (processOnly && (output || !trajectory)) return '只检查过程时请保留硬性轨迹规则，并移除硬性输出规则。'
  if (pending) return '回流轨迹只能说明执行过程。请填写期望输出，或明确选择只检查过程。'
  for (const r of spec.deterministic ?? []) {
    if (r.kind === 'includes' && (typeof r.value !== 'string' || !r.value.trim())) return '期望包含的文本不能为空。'
    if (r.kind === 'text_match' && !r.pattern) return '请填写要匹配的表达式。'
    if (r.kind === 'command') return 'Web 评测不支持运行用例中的命令，请换用输出或轨迹检查。'
  }
  if (spec.rubric && !spec.rubric.dimensions.length) return '请为评委添加评分维度。'
}
