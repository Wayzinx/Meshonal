import { expect, it } from 'vitest'
import { createMockEval } from '../../api/mock-eval'
import { wilson95 } from '../../api/mock-eval-samples'

it('演示基准按真实试跑条数生成概览、用例和标签，深链命中同一份数据', async () => {
  const ds = createMockEval(true, () => undefined)
  const suites = await ds.evalSuites()
  const selected = suites.find((s) => s.suiteId === 'mini-delivery')!
  const cases = await ds.evalSuiteCases(selected.suiteId)
  expect(cases.cases.find((c) => c.id === 'mini-delivery-c1')?.grader.scope).toBe('output')
  await Promise.all(suites.flatMap((suite) => suite.runs.map(async (compact) => {
    const run = await ds.evalSuiteRun(suite.suiteId, compact.id)
    expect(compact.trials).toEqual([])
    expect(run.snapshot.executionMode).toBe('simulated')
    expect(run.summary).toEqual(compact.summary)
    expect(run.trials).toHaveLength(run.repeats * run.cases.length)
    expect(new Set(run.trials.map((t) => t.trace.traceId)).size).toBe(run.trials.length)
    expect(run.summary.totalTrials).toBe(run.trials.length)
    const passed = run.trials.filter((t) => t.outcome === 'pass').length
    expect(run.summary.passAt1).toEqual(wilson95(passed, run.trials.length - passed))
    expect(run.summary.passPowK.rate).toBe(run.cases.filter((c) => c.allPassed).length / run.cases.length)
    for (const c of run.cases) {
      const trials = run.trials.filter((t) => t.caseId === c.caseId)
      expect(trials).toHaveLength(run.repeats)
      expect(c.pass).toBe(trials.filter((t) => t.outcome === 'pass').length)
      expect(c.allPassed).toBe(c.pass === run.repeats)
    }
    for (const t of run.summary.byTag) {
      const tagged = run.cases.filter((c) => c.tags.includes(t.tag))
      expect(t.cases).toBe(tagged.length)
      expect(t.passAt1).toBe(tagged.reduce((n, c) => n + c.pass, 0) / (t.cases * run.repeats))
      expect(t.passPowK).toBe(tagged.filter((c) => c.allPassed).length / t.cases)
    }
  })))
})
