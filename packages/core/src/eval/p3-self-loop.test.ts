import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import { createSimpleTrace } from './trace.js'
import {
  loadSuiteCasesJsonl,
  loadSuiteManifest,
  runEvalSuite,
  saveSuiteCasesJsonl,
  saveSuiteManifest,
  type EvalSuiteCase,
} from './suite.js'
import {
  calibrateFromAnnotations,
  deleteAnnotation,
  enqueueAnnotationsFromSuiteRun,
  labelAnnotation,
  loadAnnotations,
  loadLatestCalibration,
} from './annotations.js'
import {
  discoverBoundSuites,
  evaluateRegressionGate,
  listChangeEvents,
  recordChangeEvent,
  updateChangeEventSuite,
} from './regression-hooks.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('P3 Core 自闭环能力（Dataset CRUD / 人工标注队列 / 变更回归联动）', () => {
  it('Dataset CRUD：saveSuiteCasesJsonl 与 manifest 持久化、重名校验及 disabled 用例跳过', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-p3-dataset-'))
    roots.push(root)
    const suiteDir = join(root, 'suite-a')
    const cases: EvalSuiteCase[] = [
      { id: 'c1', title: '启用用例', input: {}, grader: { deterministic: [{ kind: 'includes', value: 'OK' }] } },
      { id: 'c2', title: '停用用例', disabled: true, input: {}, grader: { deterministic: [{ kind: 'includes', value: 'NOPE' }] } },
    ]
    await saveSuiteCasesJsonl(join(suiteDir, 'cases.jsonl'), cases)
    const loaded = await loadSuiteCasesJsonl(join(suiteDir, 'cases.jsonl'))
    expect(loaded).toHaveLength(2)
    expect(loaded[1]!.disabled).toBe(true)

    await expect(saveSuiteCasesJsonl(join(suiteDir, 'cases.jsonl'), [cases[0]!, cases[0]!])).rejects.toThrow(/重复/)

    await saveSuiteManifest(suiteDir, {
      id: 'suite-a',
      title: '测试套件 A',
      kind: 'steward',
      bindings: [{ kind: 'steward', targetId: '*', mode: 'auto_run', minPassPowK: 0.9 }],
    })
    const manifest = await loadSuiteManifest(suiteDir)
    expect(manifest?.title).toBe('测试套件 A')
    expect(manifest?.bindings?.[0]?.mode).toBe('auto_run')

    const run = await runEvalSuite(
      { id: 'suite-a', title: '测试套件 A', kind: 'steward', cases: loaded },
      async (tc) => ({ text: 'OK', trace: createSimpleTrace({ source: 'steward', name: tc.id }) }),
    )
    expect(run.summary.totalCases).toBe(1)
    expect(run.summary.passAt1.rate).toBe(1)
  })

  it('人工标注队列：优先抽样失败样本、自动去重与 dev/holdout 切分，驱动真实 Meta-Eval 校准', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-p3-ann-'))
    roots.push(root)
    const meshonalDir = join(root, '.meshonal')
    const cases: EvalSuiteCase[] = Array.from({ length: 12 }, (_, i) => ({
      id: `c-${i + 1}`,
      title: `用例 ${i + 1}`,
      input: { q: `问题 ${i + 1}` },
      grader: { deterministic: [{ kind: 'includes', value: 'PASS' }] },
    }))
    const run = await runEvalSuite(
      { id: 'st', title: '管家套件', kind: 'steward', cases },
      async (tc) => {
        const idx = Number(tc.id.split('-')[1])
        return {
          text: idx <= 6 ? 'PASS' : 'FAIL',
          trace: createSimpleTrace({ source: 'steward', name: tc.id, input: tc.input, output: idx <= 6 ? 'PASS' : 'FAIL' }),
        }
      },
      { targetLabel: 'v1' },
    )

    // 抽样 12 条，优先排失败题在前，且重复抽样自动去重
    const first = await enqueueAnnotationsFromSuiteRun(meshonalDir, run, { limit: 12 })
    expect(first.added).toHaveLength(12)
    expect(first.added[0]!.judgeOutcome).toBe('fail')
    const second = await enqueueAnnotationsFromSuiteRun(meshonalDir, run, { limit: 12 })
    expect(second.added).toHaveLength(0)

    // 将其中 10 条放到 holdout、2 条放 dev，全部按裁判结果一致标完 → Kappa=1, FAR=0, ready=true
    const items = await loadAnnotations(meshonalDir)
    for (const [i, item] of items.entries()) {
      await labelAnnotation(meshonalDir, item.id, {
        split: i < 10 ? 'holdout' : 'dev',
        humanOutcome: item.judgeOutcome === 'pass' ? 'pass' : 'fail',
        labeledBy: 'alice',
        humanNote: '复核无误',
      })
    }

    const cal = await calibrateFromAnnotations(meshonalDir, { suiteId: 'st' })
    expect(cal.sampleCount).toBe(12)
    expect(cal.report.ready).toBe(true)
    expect(cal.report.holdout.n).toBe(10)
    expect(cal.report.holdout.falseAcceptRate).toBe(0)
    expect(cal.report.holdout.cohensKappa).toBe(1)

    const persisted = await loadLatestCalibration(meshonalDir)
    expect(persisted?.report.ready).toBe(true)

    expect(await deleteAnnotation(meshonalDir, items[0]!.id)).toBe(true)
    expect((await loadAnnotations(meshonalDir)).length).toBe(11)
  })

  it('变更回归联动：按显式绑定与技能目录约定发现套件，并计算门禁与落盘变更事件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-p3-hooks-'))
    roots.push(root)
    const stores = await initProject(root)

    // 1) skills/greeting/evals/triggers.jsonl 约定自动发现
    const skillEvalDir = join(stores.paths.skills, 'greeting', 'evals')
    await mkdir(skillEvalDir, { recursive: true })
    await writeFile(join(skillEvalDir, 'triggers.jsonl'), '{"id":"t1","query":"你好","shouldTrigger":true}\n')
    const skillMatches = await discoverBoundSuites(stores, 'skill', 'greeting')
    expect(skillMatches.map((m) => m.suiteId)).toContain('skill-greeting')

    // 2) 显式 workflow binding (auto_run + minPassPowK)
    const wfSuiteDir = join(stores.meshonalDir, 'evals', 'suites', 'wf-main')
    await saveSuiteManifest(wfSuiteDir, {
      id: 'wf-main',
      title: '主流程回归',
      kind: 'workflow',
      config: { workflowId: 'sdlc' },
      bindings: [{ kind: 'workflow', targetId: 'sdlc', mode: 'auto_run', minPassPowK: 0.9, maxRegressionCases: 0 }],
    })
    const wfMatches = await discoverBoundSuites(stores, 'workflow', 'sdlc')
    expect(wfMatches).toHaveLength(1)
    expect(wfMatches[0]!.mode).toBe('auto_run')
    expect(wfMatches[0]!.minPassPowK).toBe(0.9)

    // 3) 门禁判定：候选退化 1 题 -> passed=false
    const suiteDef = {
      id: 'wf-main',
      title: '主流程回归',
      kind: 'workflow' as const,
      cases: [1, 2].map((i) => ({ id: `c${i}`, title: `C${i}`, input: { outputPath: 'report.md' }, grader: { deterministic: [{ kind: 'includes' as const, value: 'OK' }] } })),
    }
    const base = await runEvalSuite(suiteDef, async (tc) => ({ text: 'OK', trace: createSimpleTrace({ source: 'workflow', name: tc.id }) }), { executionMode: 'live' })
    const cand = await runEvalSuite(suiteDef, async (tc) => ({ text: tc.id === 'c2' ? 'BAD' : 'OK', trace: createSimpleTrace({ source: 'workflow', name: tc.id }) }), { executionMode: 'live' })
    const insufficient = await runEvalSuite(suiteDef, async () => { throw new Error('测试执行器不可用') })
    expect(evaluateRegressionGate(undefined, insufficient, {}).passed).toBe(false)
    const gate = evaluateRegressionGate(base, cand, { minPassPowK: 0.9, maxRegressionCases: 0 })
    expect(gate.passed).toBe(false)
    expect(gate.regressionCount).toBe(1)
    expect(gate.warnings.length).toBeGreaterThanOrEqual(2)

    // 4) 记录与更新变更事件
    const ev = await recordChangeEvent(stores.meshonalDir, {
      actor: 'alice',
      reason: '优化 prompt',
      targetKind: 'workflow',
      targetId: 'sdlc',
      summary: '修改流水线 sdlc',
      matchedSuites: [{ suiteId: 'wf-main', suiteTitle: '主流程回归', kind: 'workflow', mode: 'auto_run', status: 'running' }],
    })
    await updateChangeEventSuite(stores.meshonalDir, ev.id, 'wf-main', { status: 'regressed', gatePassed: false, regressionCount: 1 })
    const listed = await listChangeEvents(stores.meshonalDir)
    expect(listed[0]?.matchedSuites[0]).toMatchObject({ status: 'regressed', gatePassed: false, regressionCount: 1 })
  })
})
