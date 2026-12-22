import { describe, expect, it } from 'vitest'
import { gradeOutput, type HybridGraderSpec } from './graders.js'
import { evaluateRegressionGate } from './regression-hooks.js'
import { compareSuiteRuns, formatSuiteReport, runEvalSuite, traceToSuiteCase, type EvalSuiteCase, type RunEvalSuiteOptions } from './suite.js'
import { createSimpleTrace, fromStewardMessage } from './trace.js'

const trace = createSimpleTrace({ source: 'steward', name: '算术问答', input: { text: '1+1?' }, output: '3' })
const answer = async () => ({ text: '3', trace })
const questions = (expected = '3', count = 3): EvalSuiteCase[] => Array.from({ length: count }, (_, i) => ({
  id: `q${i}`, title: '算术问答', input: { text: '1+1?' },
  grader: { deterministic: [{ kind: 'includes', value: expected }] },
}))
const suite = (cases: EvalSuiteCase[]) => ({ id: 'numbers', title: '算术', kind: 'steward' as const, cases })

describe('评分范围与证据完整性', () => {
  it('空规则、空预期和纯软性规则均不能判通过', async () => {
    const invalid: HybridGraderSpec[] = [
      {}, { deterministic: [], trajectory: [] },
      { deterministic: [{ kind: 'includes', value: '' }] },
      { deterministic: [{ kind: 'includes', value: '3', hard: false }] },
      { trajectory: [{ kind: 'must_call_tools', tools: [] }] },
      { scope: 'trajectory', trajectory: [{ kind: 'max_tool_errors', max: 0 }], deterministic: [{ kind: 'includes', value: '3' }] },
    ]
    for (const spec of invalid) {
      const result = await gradeOutput(await answer(), spec)
      expect(result).toMatchObject({ outcome: 'insufficient', score: 0, checks: [{ hard: true, outcome: 'insufficient' }] })
    }
  })

  it('回流错答仅有过程信息时不能取得满分，旧版回流数据也需要补充预期', async () => {
    const c = traceToSuiteCase(trace, { id: 'wrong', title: '错误回答' })
    expect(c.grader.scope).toBe('output')
    const result = await gradeOutput(await answer(), c.grader)
    expect(result).toMatchObject({ outcome: 'insufficient', score: 0 })
    expect(result.checks[0]!.reason).toContain('尚未验证输出')
    const legacy = { ...c, grader: { trajectory: c.grader.trajectory } }
    let executions = 0
    const run = await runEvalSuite(suite([legacy]), () => { executions++; return answer() })
    expect(executions).toBe(0)
    expect(run.cases[0]).toMatchObject({ insufficient: 1, scope: 'output', allPassed: false })
    expect(evaluateRegressionGate(undefined, run)).toMatchObject({ passed: false, verdict: 'inconclusive' })
    const corrected = { ...legacy, grader: { ...legacy.grader, deterministic: [{ kind: 'includes' as const, value: '2' }] } }
    expect((await runEvalSuite(suite([corrected]), answer)).summary.failedTrials).toBe(1)
  })

  it('显式仅测过程的回流和原来的手写流程专测都能独立通过', async () => {
    const c = traceToSuiteCase(trace, { id: 'process', title: '监控工具', grader: { scope: 'trajectory', trajectory: [{ kind: 'max_tool_errors', max: 0 }] } })
    const manual = { id: 'manual', title: '预算', input: {}, grader: { trajectory: [{ kind: 'max_tokens' as const, max: 10 }] } }
    const run = await runEvalSuite(suite([c, manual]), answer)
    expect(run.summary.passedTrials).toBe(2)
    expect(run.trials.every(t => t.grade.scope === 'trajectory')).toBe(true)
    expect(formatSuiteReport(run)).toContain('仅评测过程')
    expect(evaluateRegressionGate(undefined, run).passed).toBe(false)
  })

  it('首跑和后续运行、基线均要求完整证据，即使宽松阈值也不放行执行异常', async () => {
    const definition = suite(questions('3', 10))
    const mixed = await runEvalSuite(definition, async c => c.id === 'q0' ? answer() : { trace, error: '执行中断' }, { executionMode: 'live' })
    const good = await runEvalSuite(definition, answer, { executionMode: 'live' })
    expect(mixed.summary).toMatchObject({ insufficientTrials: 9, passAt1: { n: 1, rate: 1 }, passPowK: { rate: 0.1 } })
    for (const [base, current] of [[undefined, mixed], [good, mixed], [mixed, good]] as const) {
      const gate = evaluateRegressionGate(base, current, { minPassPowK: 0, maxRegressionCases: 10 })
      expect(gate).toMatchObject({ passed: false, verdict: 'inconclusive' })
      expect(gate.warnings[0]).toContain('9 次试跑证据不足')
      if (base) expect(compareSuiteRuns(base, current).incomparableReason).toBe(gate.warnings[0])
    }
  })

  it('只改预期、不改输出时手动对比和门禁都不能宣称更好', async () => {
    const run = (expected: string, options: RunEvalSuiteOptions = {}) => runEvalSuite(suite(questions(expected)), answer, options)
    const base = await run('2', { executionMode: 'offline' })
    const current = await run('3', { executionMode: 'offline' })
    for (const other of [
      base, await run('3', { executionMode: 'live' }), await run('3', { executionMode: 'offline', repeats: 2 }),
      { ...base, snapshot: { ...current.snapshot, graderHash: '' } },
      { ...current, snapshot: { ...current.snapshot, graderHash: 'changed' } },
    ]) {
      const diff = compareSuiteRuns(other, current)
      expect(diff).toMatchObject({ verdict: 'inconclusive', wins: 0, losses: 0, improvements: [], regressions: [] })
      expect(diff.incomparableReason).toBeTruthy()
      expect(evaluateRegressionGate(other, current)).toMatchObject({ passed: false, verdict: 'inconclusive', warnings: [diff.incomparableReason] })
      expect(formatSuiteReport(current, diff)).not.toContain('ΔPass')
    }
  })

  it('拒绝重复 ID，防止把两条用例的试跑合并为一次通过', async () => {
    const [c] = questions()
    await expect(runEvalSuite(suite([c!, c!]), answer)).rejects.toThrow('用例 ID 重复')
  })

  it('缺失或重复试跑、历史空判分都不能通过门禁', async () => {
    const run = await runEvalSuite(suite(questions()), answer)
    for (const trials of [[], run.trials.slice(1), [run.trials[0]!, run.trials[0]!, run.trials[2]!]]) {
      expect(evaluateRegressionGate(undefined, { ...run, trials }).passed).toBe(false)
    }
    run.trials[0]!.grade.checks = []
    expect(evaluateRegressionGate(undefined, run).passed).toBe(false)
  })

  it('模拟执行支持离线对比，不能作为真实模型放行证据', async () => {
    const run = await runEvalSuite(suite(questions()), async () => ({ text: '3', trace: { ...trace, harness: 'mock' } }))
    expect(run.snapshot.executionMode).toBe('simulated')
    expect(run.summary.passAt1.rate).toBe(1)
    expect(evaluateRegressionGate(undefined, run).passed).toBe(false)
    expect(formatSuiteReport(run)).toContain('模拟执行')
  })

  it('不把工具的未知回执计为成功，用量按全部模型回合汇总', async () => {
    const at = new Date().toISOString()
    const steward = fromStewardMessage({
      id: 'm', threadId: 'thread', role: 'steward', text: '完成', at, status: 'done',
      tools: [{ id: 't1', tool: 'lookup', input: {} }],
    }, { llmTurns: [1, 2].map(round => ({
      round, startedAt: at, endedAt: at, durationMs: 1, toolCalls: 1, usage: { inputTokens: 10, outputTokens: 4 },
    })) })
    expect(steward.usage).toMatchObject({ inputTokens: 20, outputTokens: 8 })
    expect((await gradeOutput({ trace: steward }, { trajectory: [{ kind: 'max_tool_errors', max: 0 }] })).outcome).toBe('insufficient')
  })
})

describe('真实输出回归门禁', () => {
  const cases = questions('3').map((c, i) => ({ ...c, input: { text: `题目${i}` } }))
  const run = (pass: number, options: RunEvalSuiteOptions = {}) =>
    runEvalSuite(suite(cases), async c => ({ text: Number(c.id.slice(1)) < pass ? '3' : '错', trace }), { executionMode: 'live', ...options })

  it('初次及持平时都执行绝对门槛，即使显式阈值为零也不放行全失败', async () => {
    const bad = await run(0)
    const partial = await run(2)
    const good = await run(3)
    expect(compareSuiteRuns(bad, await run(0)).verdict).toBe('same')
    for (const base of [undefined, bad]) {
      for (const policy of [undefined, { minPassPowK: 0, maxRegressionCases: 3 }]) {
        const gate = evaluateRegressionGate(base, await run(0), policy)
        expect(gate.passed).toBe(false)
        expect(gate.warnings.join()).toContain('没有任何输出用例连续通过')
      }
    }
    expect(evaluateRegressionGate(partial, await run(2)).passed).toBe(false)
    expect(evaluateRegressionGate(partial, await run(2), { minPassPowK: 0.6 }).passed).toBe(true)
    expect(evaluateRegressionGate(good, partial, { minPassPowK: 0.6, maxRegressionCases: 1 }).passed).toBe(true)
    expect(evaluateRegressionGate(bad, good).passed).toBe(true)
    expect(evaluateRegressionGate(undefined, good, { minPassPowK: Number.NaN }).passed).toBe(false)
  })

  it('单条输出用例可按规则通过，重复试跑和换 ID 不会放大不同输入数', async () => {
    for (const count of [1, 3]) {
      const execute = () => runEvalSuite(suite(questions('3', count)), answer, { executionMode: 'live', repeats: 4 })
      const base = await execute()
      const next = await execute()
      const gate = evaluateRegressionGate(base, next)
      expect(gate.passed).toBe(true)
      expect(gate.notes[0]).toContain('1 个不同的输入')
      const wrong = await runEvalSuite(suite(questions('3', count)), async () => ({ text: '错', trace }), { executionMode: 'live', repeats: 4 })
      expect(evaluateRegressionGate(base, wrong).status).toBe('regressed')
      expect(evaluateRegressionGate(wrong, wrong).status).toBe('below_threshold')
      expect(compareSuiteRuns(base, next)).toMatchObject({ distinctInputs: 1, verdict: 'inconclusive' })
    }
  })

  it('过程、状态、长度与仅禁止词都不单独证明内容，混合时不能稀释内容失败率', async () => {
    const specs: HybridGraderSpec[] = [
      { scope: 'trajectory', trajectory: [{ kind: 'max_tool_errors', max: 0 }] },
      { deterministic: [{ kind: 'field_assert', path: 'status', op: 'equals', value: 'done' }] },
      { deterministic: [{ kind: 'min_length', min: 1 }] },
      { deterministic: [{ kind: 'includes', value: '无关', negate: true }] },
    ]
    const other = specs.map((grader, i) => ({ ...cases[0]!, id: `process-${i}`, grader }))
    const check = (items: EvalSuiteCase[]) => runEvalSuite(suite(items), async c => ({
      text: c.id === 'q0' ? '错' : '3', structured: { status: 'done' }, trace,
    }), { executionMode: 'live' })
    const process = await check(other)
    expect(process.summary.passedTrials).toBe(4)
    expect(evaluateRegressionGate(undefined, process).warnings[0]).toContain('缺少输出内容')
    const mixed = await check([...other, ...cases])
    expect(mixed.summary.passPowK.rate).toBeGreaterThan(0.8)
    expect(evaluateRegressionGate(undefined, mixed, { minPassPowK: 0.8 }).passed).toBe(false)
    expect(evaluateRegressionGate(undefined, mixed, { minPassPowK: 0.6 }).passed).toBe(true)
  })

  it('离线、模拟、未记录模式和与轨迹冲突的成绩不能冒充在线输出', async () => {
    const offline = await run(3, { executionMode: 'offline' })
    const legacy = await run(3, { executionMode: undefined })
    const simulated = await runEvalSuite(suite(cases), async () => ({ text: '3', trace: { ...trace, harness: 'mock' } }), { executionMode: 'live' })
    expect(simulated.snapshot.executionMode).toBe('simulated')
    const forged = { ...simulated, snapshot: { ...simulated.snapshot, executionMode: 'live' as const } }
    for (const candidate of [offline, simulated, legacy, forged]) {
      expect(evaluateRegressionGate(undefined, candidate).passed).toBe(false)
      expect(evaluateRegressionGate(candidate, candidate).passed).toBe(false)
    }
    expect(compareSuiteRuns(legacy, legacy).incomparableReason).toContain('历史模式未知')
    expect(compareSuiteRuns(forged, forged).incomparableReason).toContain('运行模式不一致')
    expect(compareSuiteRuns(offline, await run(3, { executionMode: 'offline' }))).toMatchObject({ verdict: 'same', executionMode: 'offline' })
  })
})
