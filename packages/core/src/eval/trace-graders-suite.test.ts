import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RunExecutionTrace, StewardMessage } from '../api.js'
import { exportOtelSpans, fromStewardMessage, fromWorkflowTrace, stewardRecipeKey } from './trace.js'
import { gradeOutput, graderConfigHash, resolveFieldPath } from './graders.js'
import {
  appendSuiteCaseJsonl,
  compareSuiteRuns,
  formatSuiteReport,
  listSuiteRuns,
  loadSuiteCasesJsonl,
  runEvalSuite,
  traceToSuiteCase,
  type EvalSuiteDefinition,
} from './suite.js'
import { evaluateJudgeCalibration, type JudgeCalibrationSample } from './calibration.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('统一执行轨迹（AgentTrace）', () => {
  it('将 Workflow RunExecutionTrace 投影为统一 AgentTrace 并支持 OTel 导出', () => {
    const wfTrace: RunExecutionTrace = {
      runId: 'run-1',
      requirementId: 'REQ-001',
      workflowId: 'delivery',
      workflowTitle: '交付流水线',
      status: 'succeeded',
      startedAt: '2026-11-26T00:00:00.000Z',
      endedAt: '2026-11-26T00:01:00.000Z',
      totalMs: 60000,
      activeMs: 50000,
      waitMs: 10000,
      idleGapMs: 0,
      totalTokens: 1500,
      fallbackCount: 0,
      toolCallCount: 1,
      bottlenecks: [{ nodeId: 'dev', nodeTitle: '研发', kind: 'output_repair', severity: 'warn', summary: '修正 1 次' }],
      handoffs: [{ fromNodeId: 'prd', fromTitle: 'PRD', toNodeId: 'dev', toTitle: '研发', kind: 'dep', artifacts: [], artifactCount: 1, status: 'passed' }],
      nodes: [{
        nodeId: 'dev', title: '研发', kind: 'agent', role: 'dev', status: 'succeeded',
        startedAt: '2026-11-26T00:00:10.000Z', endedAt: '2026-11-26T00:00:50.000Z',
        totalMs: 40000, activeMs: 40000, waitMs: 0, tokens: 1500, fallbackCount: 0, toolCallCount: 1, longStepCount: 0,
        outputs: [], bottlenecks: [],
        attempts: [{
          attempt: 1, status: 'succeeded', signals: [],
          invocations: [{
            id: 'inv-1', attempt: 1, fallbackIndex: 0, role: 'producer', agentRole: 'dev', harness: 'native', model: 'gpt-5',
            startedAt: '2026-11-26T00:00:10.000Z', endedAt: '2026-11-26T00:00:45.000Z', durationMs: 35000, outcome: 'ok',
            tokens: { input: 1000, output: 500 }, messages: [], signals: [],
            toolSpans: [{ callId: 'c1', seqStart: 1, tool: 'bash', input: 'npm test', output: 'ok', ok: true, startedAt: '2026-11-26T00:00:20.000Z', endedAt: '2026-11-26T00:00:25.000Z', durationMs: 5000 }],
          }],
        }],
      }],
      idleGaps: [],
    }
    const unified = fromWorkflowTrace(wfTrace, { recipeKey: 'abc123' })
    expect(unified.source).toBe('workflow')
    expect(unified.usage).toEqual({ inputTokens: 1000, outputTokens: 500, cachedTokens: undefined, costUsd: undefined })
    expect(unified.spans.map((s) => s.kind)).toEqual(['node', 'llm', 'tool', 'handoff'])
    expect(unified.bottlenecks).toHaveLength(1)

    const otel = exportOtelSpans(unified)
    expect(otel).toHaveLength(5)
    expect(otel[0]!.attributes['gen_ai.usage.input_tokens']).toBe(1000)
    expect(otel[0]!.attributes['meshonal.recipe_key']).toBe('abc123')
  })

  it('从 StewardMessage 构建轨迹并稳定计算 recipeKey', () => {
    const keyA = stewardRecipeKey({ systemPromptHash: 'p1', toolNames: ['b', 'a'], model: 'm1', harness: 'native' })
    const keyB = stewardRecipeKey({ systemPromptHash: 'p1', toolNames: ['a', 'b'], model: 'm1', harness: 'native' })
    const keyC = stewardRecipeKey({ systemPromptHash: 'p2', toolNames: ['a', 'b'], model: 'm1', harness: 'native' })
    expect(keyA).toBe(keyB)
    expect(keyA).not.toBe(keyC)

    const msg: StewardMessage = {
      id: 'm-1', threadId: 't-1', role: 'steward', at: '2026-11-26T00:00:00.000Z',
      text: '已完成 [1]', status: 'done',
      usage: { inputTokens: 420, outputTokens: 80 }, durationMs: 1200, recipeKey: keyA,
      tools: [{ id: 'tc-1', tool: 'space_overview', input: { spaceId: 'shop' }, ok: true, ms: 30, summary: '1 条' }],
      feedback: { rating: 'down', reason: 'wrong', at: '2026-11-26T00:02:00.000Z' },
    }
    const trace = fromStewardMessage(msg, { userText: '进度怎么样？', model: 'm1' })
    expect(trace.usage).toEqual({ inputTokens: 420, outputTokens: 80 })
    expect(trace.usageEstimated).toBeUndefined()
    expect(trace.scores?.[0]).toMatchObject({ name: 'human_feedback', pass: false, reason: 'wrong' })
  })
})

describe('三层混合评分器（Hybrid Grader）', () => {
  it('支持路径通配断言、L1/L2/L3 组合打分与硬性失败短路跳过裁判', async () => {
    const sampleData = {
      blocks: [
        { type: 'entity', view: 'card', ref: { spaceId: 'shop', id: 'REQ-002' } },
        { type: 'lanes', rows: [{ id: 'r1' }] },
      ],
    }
    expect(resolveFieldPath(sampleData, 'blocks[].type')).toEqual(['entity', 'lanes'])

    const trace = fromStewardMessage(
      {
        id: 'm-2', threadId: 't-1', role: 'steward', at: '2026-11-26T00:00:00.000Z',
        text: '需求进度正常 [1]', status: 'done', usage: { inputTokens: 300, outputTokens: 50 }, durationMs: 500,
        tools: [{ id: 't1', tool: 'find', input: {}, ok: true, ms: 20 }],
      },
      { llmTurns: [{ round: 1, startedAt: '2026-11-26T00:00:00.000Z', endedAt: '2026-11-26T00:00:00.500Z', durationMs: 500, toolCalls: 1 }] },
    )

    let judgeCalls = 0
    const judge = async () => {
      judgeCalls++
      return {
        outcome: 'pass' as const,
        reason: '准确且简洁',
        dimensions: [
          { id: 'accuracy', score: 90, reason: '事实准确' },
          { id: 'clarity', score: 80, reason: '表达清晰' },
        ],
        usage: { inputTokens: 100, outputTokens: 30 },
      }
    }

    const spec = {
      deterministic: [
        { kind: 'max_length' as const, max: 50 },
        { kind: 'field_assert' as const, path: 'blocks', op: 'some_match' as const, value: { type: 'entity', view: 'card' } },
        { kind: 'json_schema' as const, path: 'blocks.0', schema: { type: 'object', required: ['type', 'view'], properties: { type: { const: 'entity' }, view: { type: 'string' } } } },
      ],
      trajectory: [
        { kind: 'must_call_tools' as const, tools: ['find'], requireOk: true },
        { kind: 'forbid_tools' as const, tools: ['delete_space'] },
        { kind: 'max_tool_errors' as const, max: 0 },
        { kind: 'max_tokens' as const, max: 1000 },
      ],
      rubric: {
        threshold: 80,
        dimensions: [
          { id: 'accuracy', name: '准确性', weight: 0.7, criteria: '与事实一致' },
          { id: 'clarity', name: '清晰度', weight: 0.3, criteria: '简洁明确' },
        ],
      },
    }

    const okRes = await gradeOutput({ text: '需求进度正常 [1]', structured: sampleData, trace }, spec, { judge, judgeModel: 'gpt-4.1-mini' })
    expect(okRes.outcome).toBe('pass')
    expect(judgeCalls).toBe(1)
    expect(okRes.layers.rubric.passed).toBe(1)
    expect(okRes.usage).toEqual({ inputTokens: 100, outputTokens: 30 })
    expect(okRes.graderConfigHash).toBe(graderConfigHash(spec, 'gpt-4.1-mini'))

    // L1 失败时应短路跳过 L3 裁判，不调用 judge。
    const failRes = await gradeOutput({ text: 'x'.repeat(100), structured: sampleData, trace }, spec, { judge, judgeModel: 'gpt-4.1-mini' })
    expect(failRes.outcome).toBe('fail')
    expect(failRes.judgeSkipped).toBe(true)
    expect(judgeCalls).toBe(1)
  })

  it('支持在隔离目录执行确定性 command 校验', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-grader-cmd-'))
    roots.push(dir)
    const pass = await gradeOutput({}, { deterministic: [{ kind: 'command', command: 'node -e "process.exit(0)"' }] }, { cwd: dir })
    expect(pass.outcome).toBe('pass')
    const fail = await gradeOutput({}, { deterministic: [{ kind: 'command', command: 'node -e "process.exit(2)"' }] }, { cwd: dir })
    expect(fail.outcome).toBe('fail')
  })
})

describe('数据驱动基准套件（Pass^k、双快照落盘、基线对比与 Bad Case 回流）', () => {
  it('区分 Pass@1 与 Pass^k 稳定性，支持落盘对比与 Trace 回流用例', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'meshonal-suite-out-'))
    roots.push(outDir)

    const suite: EvalSuiteDefinition = {
      id: 'demo-suite',
      title: '演示套件',
      kind: 'steward',
      cases: [
        { id: 'c1', title: '稳定用例', tags: ['p0'], input: { text: 'q1' }, grader: { deterministic: [{ kind: 'includes', value: 'OK' }] } },
        { id: 'c2', title: '偶发抖动用例', tags: ['p0', 'flaky'], input: { text: 'q2' }, grader: { deterministic: [{ kind: 'includes', value: 'OK' }] } },
        { id: 'c3', title: '另一稳定用例', tags: ['p1'], input: { text: 'q3' }, grader: { deterministic: [{ kind: 'includes', value: 'OK' }] } },
      ],
    }

    // 基线：c1 3/3，c2 2/3（抖动），c3 3/3 → Pass@1 = 8/9，Pass^3 = 2/3
    const baseline = await runEvalSuite(
      suite,
      async (tc, { repeat }) => {
        const text = tc.id === 'c2' && repeat === 2 ? 'BAD' : 'OK'
        const trace = fromStewardMessage({
          id: `${tc.id}-${repeat}`, threadId: 't', role: 'steward', at: new Date().toISOString(),
          text, status: 'done', usage: { inputTokens: 100, outputTokens: 20 }, durationMs: 50,
          recipeKey: 'recipe-base', tools: [{ id: '1', tool: 'find', input: {}, ok: true, ms: 10 }],
        }, { userText: String(tc.input.text) })
        return { text, trace }
      },
      { repeats: 3, targetLabel: 'v1', outDir },
    )

    expect(baseline.summary.passedTrials).toBe(8)
    expect(baseline.summary.passPowK).toEqual({ rate: 2 / 3, passedCases: 2, totalCases: 3, k: 3 })
    expect(baseline.snapshot.targetRecipeKey).toBe('recipe-base')

    // 候选：全部 3/3 稳定通过 → verdict = better
    const candidate = await runEvalSuite(
      suite,
      async (tc, { repeat }) => {
        const trace = fromStewardMessage({
          id: `${tc.id}-${repeat}`, threadId: 't', role: 'steward', at: new Date().toISOString(),
          text: 'OK', status: 'done', usage: { inputTokens: 90, outputTokens: 18 }, durationMs: 40,
          recipeKey: 'recipe-v2', tools: [{ id: '1', tool: 'find', input: {}, ok: true, ms: 10 }],
        }, { userText: String(tc.input.text) })
        return { text: 'OK', trace }
      },
      { repeats: 3, targetLabel: 'v2', outDir },
    )

    const comparison = compareSuiteRuns(baseline, candidate)
    expect(comparison.verdict).toBe('better')
    expect(comparison.improvements.map((i) => i.caseId)).toEqual(['c2'])
    expect(comparison.regressions).toEqual([])
    expect(comparison.passPowKDelta).toBeCloseTo(1 / 3)
    expect(formatSuiteReport(candidate, comparison)).toContain('Pass^3：100.0%')
    expect((await listSuiteRuns(outDir)).length).toBe(2)

    // Trace 回流 JSONL
    const failedTrial = baseline.trials.find((t) => t.outcome === 'fail')!
    const regCase = traceToSuiteCase(failedTrial.trace, { id: 'reg-c2', title: '来自线上抖动的回归用例' })
    const jsonl = join(outDir, 'cases.jsonl')
    await Promise.all([appendSuiteCaseJsonl(jsonl, regCase), appendSuiteCaseJsonl(jsonl, regCase)])
    await expect(appendSuiteCaseJsonl(jsonl, { ...regCase, source: { kind: 'trace', traceId: 'another-trace' } })).rejects.toThrow('用例 ID 重复')
    const loaded = await loadSuiteCasesJsonl(jsonl)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]!.source).toMatchObject({ kind: 'trace', traceId: failedTrial.trace.traceId })
  })
})

describe('评委校准（Meta-Eval）', () => {
  it('区分 dev 与 holdout，准确计算误放行率与 Kappa 并给出准入告警', () => {
    const goodSamples: JudgeCalibrationSample[] = [
      ...Array.from({ length: 6 }, (_, i) => ({ id: `d-p-${i}`, split: 'dev' as const, humanOutcome: 'pass' as const, judgeOutcome: 'pass' as const })),
      ...Array.from({ length: 6 }, (_, i) => ({ id: `d-f-${i}`, split: 'dev' as const, humanOutcome: 'fail' as const, judgeOutcome: 'fail' as const })),
      ...Array.from({ length: 6 }, (_, i) => ({ id: `h-p-${i}`, split: 'holdout' as const, humanOutcome: 'pass' as const, judgeOutcome: 'pass' as const })),
      ...Array.from({ length: 6 }, (_, i) => ({ id: `h-f-${i}`, split: 'holdout' as const, humanOutcome: 'fail' as const, judgeOutcome: 'fail' as const })),
    ]
    const ready = evaluateJudgeCalibration(goodSamples, { judgeModel: 'gpt-4.1-mini' })
    expect(ready.ready).toBe(true)
    expect(ready.holdout.falseAcceptRate).toBe(0)
    expect(ready.holdout.cohensKappa).toBe(1)

    // 模拟裁判把 2 条失败案例误放行
    const leaky = goodSamples.map((s) => (s.id === 'h-f-0' || s.id === 'h-f-1' ? { ...s, judgeOutcome: 'pass' as const } : s))
    const report = evaluateJudgeCalibration(leaky)
    expect(report.ready).toBe(false)
    expect(report.holdout.falseAcceptRate).toBeCloseTo(2 / 6)
    expect(report.warnings.some((w) => w.includes('误放行率'))).toBe(true)
  })
})
