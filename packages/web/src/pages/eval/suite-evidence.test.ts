import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { EvalSuiteComparison, EvalSuiteRun } from '@meshonal/core'
import { describe, expect, it } from 'vitest'
import { comparisonBlocker, executionModeLabel, SuiteComparison, SuiteEvidence, SuiteTags } from './suite-evidence'

function run(): EvalSuiteRun {
  return {
    id: 'a', suiteId: 'qa', suiteTitle: '验收', targetLabel: 'v1', kind: 'steward', repeats: 3, startedAt: '', endedAt: '',
    cases: [], trials: [],
    snapshot: { casesHash: 'cases', graderHash: 'grader', executionMode: 'offline' },
    summary: {
      totalCases: 2, totalTrials: 6, passedTrials: 6, failedTrials: 0, insufficientTrials: 0,
      passAt1: { n: 6, rate: 1, low: 0.61, high: 1 }, passPowK: { k: 3, passedCases: 2, totalCases: 2, rate: 1 },
      meanScore: 100, avgTokensPerTrial: 20, totalUsage: { inputTokens: 80, outputTokens: 40 },
      latencyMs: { avg: 10, p50: 10, p95: 10 }, byTag: [],
    },
  }
}

describe('基准运行证据', () => {
  it('按真实运行模式标注模拟执行，未知模式不当成在线', () => {
    expect(executionModeLabel('simulated')).toContain('模拟执行')
    expect(executionModeLabel('simulated')).not.toContain('在线')
    expect(executionModeLabel('legacy')).toContain('未知')
  })

  it('分开显示通过/有效、有效/全部与缺证，明示过程检查范围和执行模式', () => {
    const r = run()
    r.summary.passAt1.n = 4
    r.summary.passedTrials = 4
    r.summary.insufficientTrials = 2
    r.cases = [{ scope: 'trajectory' }] as EvalSuiteRun['cases']
    const html = renderToStaticMarkup(createElement(SuiteEvidence, { run: r }))
    expect(html).toContain('全部 6 次试跑中，4 次通过')
    expect(html).toContain('4/4 有效试跑通过')
    expect(html).toContain('有效 4/6')
    expect(html).toContain('证据不足 2')
    expect(html).toContain('1 条用例仅检查执行过程')
    expect(html).toContain('离线执行')
  })

  it('没有有效试跑时不呈现成功率、分数、区间或标签百分比', () => {
    const r = run()
    r.summary.passAt1.n = 0
    r.summary.passedTrials = 0
    r.summary.insufficientTrials = 6
    r.summary.byTag = [{ tag: 'p0', cases: 1, passAt1: 0, passPowK: 0, meanScore: 0 }]
    const html = renderToStaticMarkup(createElement(SuiteEvidence, { run: r }))
    expect(html).toContain('没有有效试跑')
    expect(html).not.toMatch(/Wilson|%|>100<|is-ok/)
    expect(renderToStaticMarkup(createElement(SuiteTags, { run: r }))).toBe('')
  })

  it('只缺证的标签不会显示 0% 失败率', () => {
    const r = run()
    r.summary.byTag = [{ tag: 'p0', cases: 1, passAt1: 0, passPowK: 0, meanScore: 0 }]
    r.cases = [{ tags: ['p0'], pass: 0, fail: 0, insufficient: 3 }] as EvalSuiteRun['cases']
    const html = renderToStaticMarkup(createElement(SuiteTags, { run: r }))
    expect(html).toContain('暂无有效试跑')
    expect(html).toContain('缺证 3')
    expect(html).not.toContain('%')
  })
})

describe('基准可比性', () => {
  it('检查题集、评分规则、评委、重复次数、执行模式和缺证，允许变更被测配方', () => {
    const a = run()
    const b = run()
    b.snapshot.targetRecipeKey = 'new'
    expect(comparisonBlocker(a, b)).toBeUndefined()
    expect(comparisonBlocker(a, { ...b, repeats: 1 })).toContain('重复次数')
    for (const [key, name] of [['casesHash', '题集'], ['graderHash', '评分规则'], ['judgeModel', '评委'], ['executionMode', '运行模式']]) {
      expect(comparisonBlocker(a, { ...b, snapshot: { ...b.snapshot, [key!]: 'live' } })).toContain(name)
    }
    b.summary.insufficientTrials = 1
    expect(comparisonBlocker(a, b)).toContain('证据不足')
    b.summary.passAt1.n = 0
    expect(comparisonBlocker(a, b)).toContain('没有有效试跑')
  })

  it('不可比、服务端给出原因或无结论时，全部隐藏胜负和差值', () => {
    const diff = {
      baselineRunId: 'a', candidateRunId: 'b', baselineLabel: 'old', candidateLabel: 'new', sharedCases: 8, wins: 6, losses: 2, ties: 0,
      passAt1Delta: 0.2, passPowKDelta: 0.1, meanScoreDelta: 0.1, regressions: [], improvements: [], verdict: 'better',
    } satisfies EvalSuiteComparison
    for (const props of [{ diff, blocked: '题集不同' }, { diff: { ...diff, incomparableReason: '历史执行证据不足' } }, { diff: { ...diff, verdict: 'inconclusive' as const } }]) {
      const html = renderToStaticMarkup(createElement(SuiteComparison, props))
      expect(html).toMatch(/不可比|无法判断/)
      expect(html).not.toMatch(/更好|退化|持平|胜\/负|Δ|Token/)
    }
    expect(renderToStaticMarkup(createElement(SuiteComparison, { diff }))).toContain('胜/负/平 6/2/0')
  })
})

it('历史模式未知时仍能查看成绩，不给出胜负或门禁通过', () => {
  const old = run()
  delete old.snapshot.executionMode
  expect(comparisonBlocker(old, old)).toContain('运行模式')
  const html = renderToStaticMarkup(createElement(SuiteEvidence, { run: old }))
  expect(html).toContain('执行模式未知')
  expect(html).toContain('没有输出回归门禁记录')
  expect(html).not.toContain('门禁通过')
})

it('报告回看保留当时的门禁策略、基线和样本提示', () => {
  const current = run()
  current.snapshot.executionMode = 'live'
  current.gate = { passed: true, warnings: [], notes: ['只覆盖 1 个输入'], minPassPowK: 0.85, maxRegressionCases: 1, baselineRunId: 'old-version' }
  const html = renderToStaticMarkup(createElement(SuiteEvidence, { run: current }))
  expect(html).toContain('输出回归门禁通过')
  expect(html).toContain('85.0%')
  expect(html).toContain('old-version')
  expect(html).toContain('只覆盖 1 个输入')
})
