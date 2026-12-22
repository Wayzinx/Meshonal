import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { createSimpleTrace, initProject, parseRoleProfile, runEvalSuite, type HarnessAdapter, type SandboxProvider, type SandboxSpec } from '@meshonal/core'
import { protectCandidate } from '../../core/src/eval/candidates.js'
import { attachLessons } from './commands.js'
import { registerEvalRoutes } from './eval-routes.js'
import { notifyEvalChange, startEvalSuiteJob, waitSuiteJob } from './eval-suite-runner.js'
import { createRouter } from './router.js'
import type { Handler } from './routes.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(async dir => {
    await protectCandidate(join(dir, '.meshonal/quality/candidates'), true).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rm(dir, { recursive: true, force: true })
  }))
})

function fakeRequest(method: string, path: string, payload?: unknown): IncomingMessage {
  const text = payload === undefined ? '' : JSON.stringify(payload)
  const stream = Readable.from(text ? [Buffer.from(text)] : []) as unknown as IncomingMessage
  stream.method = method
  stream.url = path
  stream.headers = payload === undefined ? {} : { 'content-type': 'application/json' }
  return stream
}

it('验证统一基准套件、基线对比、Trace 一键回流与评委校准路由（进程内直调）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-eval-suites-route-'))
  roots.push(root)
  const stores = await initProject(root)
  await stores.workspaces.createRequirement({ id: 'REQ-001', title: '订单导出' })
  const writePrd = (content: string) => stores.workspaces.writeArtifact({
    ref: { workspace: 'REQ-001', path: 'inputs/prd.md' }, content, kind: 'input',
    author: { type: 'human', id: 'alice' }, reason: '更新需求',
  })
  const original = await writePrd('运行时的需求正文')
  await writePrd('后来修改的正文')
  await stores.runs.create(
    { runId: 'run-reg-001', workflowId: 'delivery', workflowVersion: '1', requirementId: 'REQ-001', status: 'failed', startedAt: new Date().toISOString(),
      nodes: { spec: { id: 'spec', status: 'failed', attempts: 1, inputs: [original], outputs: [] } }, args: { format: 'CSV' }, expansions: [] },
    { id: 'delivery', title: '交付流水线', version: '1', stages: [], nodes: [] },
  )

  // 预写入两次套件运行，测试列表、详情与 A/B 对比
  const suiteOut = join(stores.meshonalDir, 'evals', 'suites', 'mini-delivery')
  const suiteDef = {
    id: 'mini-delivery', title: '迷你交付套件', kind: 'workflow' as const,
    cases: [1, 2, 3].map((i) => ({ id: `c${i}`, title: `用例 ${i}`, input: { prd: `任务${i}` }, grader: { deterministic: [{ kind: 'includes' as const, value: 'OK' }] } })),
  }
  const runA = await runEvalSuite(suiteDef, async (tc) => ({ text: tc.id === 'c3' ? 'BAD' : 'OK', trace: createSimpleTrace({ source: 'workflow', name: tc.id, usage: { inputTokens: 100, outputTokens: 20 } }) }), { outDir: suiteOut, executionMode: 'offline', targetLabel: 'v1' })
  const runB = await runEvalSuite(suiteDef, async (tc) => ({ text: 'OK', trace: createSimpleTrace({ source: 'workflow', name: tc.id, usage: { inputTokens: 90, outputTokens: 20 } }) }), { outDir: suiteOut, executionMode: 'offline', targetLabel: 'v2' })

  const router = createRouter<Handler>()
  registerEvalRoutes((method, path, handler) => router.add(method, path, handler), async () => ({ stores, profiles: {}, harnesses: {}, knowledge: [] }))

  const call = async (method: string, path: string, payload?: unknown) => {
    const url = new URL(path, 'http://localhost')
    const matched = router.match(method, url.pathname)
    if (!matched) throw new Error(`404 ${method} ${path}`)
    return matched.handler({ stores, request: fakeRequest(method, path, payload), response: {} as ServerResponse, url, params: matched.params })
  }

  for (const [input, deterministic] of [
    [{}, [{ kind: 'command', command: 'not-executed' }]],
    [{ fixtureDir: 'host-fixtures' }, []],
    [{ fixtureFiles: { '../invalid.txt': 'fixture' } }, []],
  ]) {
    await expect(call('PUT', '/api/eval/suites/mini-delivery/cases', {
      cases: [{ id: 'invalid', title: '不合法的用例', input, grader: { deterministic } }],
    })).rejects.toMatchObject({ status: 400 })
  }
  for (const grader of [{}, { deterministic: [] }, { deterministic: [{ kind: 'includes', value: 'OK', hard: false }] }]) {
    await expect(call('PUT', '/api/eval/suites/mini-delivery/cases', {
      cases: [{ id: 'empty', title: '没有判分依据', input: {}, grader }],
    })).rejects.toMatchObject({ status: 400 })
  }

  // 1) Trace 一键沉淀为回归用例
  const exported = await call('POST', '/api/eval/traces/export-case', { runId: 'run-reg-001', suiteId: 'wf-regressions', title: '失败轨迹回归' }) as { suiteId: string; evalCase: { id: string; title: string } }
  expect(exported.suiteId).toBe('wf-regressions')
  expect(exported.evalCase.title).toBe('失败轨迹回归')
  expect(exported.evalCase).toMatchObject({ grader: { scope: 'output' }, input: { prd: '运行时的需求正文', prdVersion: original.version, args: { format: 'CSV' } } })
  await call('PUT', '/api/eval/suites/wf-regressions/cases', { cases: [exported.evalCase] })

  // 2) 套件列表
  const suites = await call('GET', '/api/eval/suites') as Array<{ suiteId: string; runCount: number; caseCount: number }>
  expect(suites.find((s) => s.suiteId === 'mini-delivery')).toMatchObject({ runCount: 2, caseCount: 3 })
  expect(suites.find((s) => s.suiteId === 'wf-regressions')).toMatchObject({ caseCount: 1 })

  // 3) 套件运行详情
  const detail = await call('GET', `/api/eval/suites/mini-delivery/runs/${runB.id}`) as { id: string; trials: unknown[] }
  expect(detail.id).toBe(runB.id)
  expect(detail.trials).toHaveLength(3)

  // 4) 两次运行 A/B 对比
  const compared = await call('POST', '/api/eval/suites/compare', { suiteId: 'mini-delivery', baselineRunId: runA.id, candidateRunId: runB.id }) as { verdict: string; improvements: unknown[] }
  expect(compared.verdict).toBe('better')
  expect(compared.improvements).toHaveLength(1)
  const changed = await runEvalSuite({ ...suiteDef, cases: suiteDef.cases.map(c => ({
    ...c, grader: { deterministic: [{ kind: 'includes' as const, value: 'UPDATED' }] },
  })) }, async tc => ({ text: 'OK', trace: createSimpleTrace({ source: 'workflow', name: tc.id }) }), { outDir: suiteOut, executionMode: 'offline' })
  expect(await call('POST', '/api/eval/suites/compare', { suiteId: 'mini-delivery', baselineRunId: runA.id, candidateRunId: changed.id }))
    .toMatchObject({ verdict: 'inconclusive', incomparableReason: expect.stringContaining('评分配置'), regressions: [] })

  // 5) 评委校准
  const cal = await call('POST', '/api/eval/calibrate', {
    judgeModel: 'gpt-4.1-mini',
    samples: [
      ...Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, split: 'holdout', humanOutcome: 'pass', judgeOutcome: 'pass' })),
      ...Array.from({ length: 5 }, (_, i) => ({ id: `f${i}`, split: 'holdout', humanOutcome: 'fail', judgeOutcome: 'fail' })),
    ],
  }) as { ready: boolean; holdout: { falseAcceptRate: number; cohensKappa: number } }
  expect(cal.ready).toBe(true)
  expect(cal.holdout.falseAcceptRate).toBe(0)
  expect(cal.holdout.cohensKappa).toBe(1)
  const singleClass = await call('POST', '/api/eval/calibrate', {
    samples: Array.from({ length: 10 }, (_, i) => ({ id: `only-pass-${i}`, split: 'holdout', humanOutcome: 'pass', judgeOutcome: 'pass' })),
  })
  expect(singleClass).toMatchObject({ ready: false })
})

it('P3 服务端全闭环：新建套件、Dataset CRUD、Web 一键执行 Skill/Steward、标注队列校准与变更回归联动', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-eval-p3-route-'))
  roots.push(root)
  const stores = await initProject(root)

  // 准备一个带 triggers.jsonl 的空间技能，验证自动发现 + 平台内零配置一键跑 Trigger 套件
  const greetingDir = join(stores.paths.skills, 'greeting')
  await mkdir(join(greetingDir, 'evals'), { recursive: true })
  await writeFile(join(greetingDir, 'SKILL.md'), '---\nname: greeting\ndescription: 处理问候语与欢迎词生成\nkeywords: [问候, 欢迎, greeting]\n---\n遇到问候请求时生成友好欢迎词。\n')
  await writeFile(
    join(greetingDir, 'evals', 'triggers.jsonl'),
    [
      JSON.stringify({ id: 'tr-1', query: '请帮我写一段欢迎词和问候语', shouldTrigger: true }),
      JSON.stringify({ id: 'tr-2', query: '帮我修复数据库索引慢查询', shouldTrigger: false }),
    ].join('\n') + '\n',
  )

  const router = createRouter<Handler>()
  const resolver = async () => ({ stores, profiles: {}, harnesses: {}, knowledge: [] })
  registerEvalRoutes((method, path, handler) => router.add(method, path, handler), resolver)

  const call = async (method: string, path: string, payload?: unknown) => {
    const url = new URL(path, 'http://localhost')
    const matched = router.match(method, url.pathname)
    if (!matched) throw new Error(`404 ${method} ${path}`)
    return matched.handler({ stores, request: fakeRequest(method, path, payload), response: {} as ServerResponse, url, params: matched.params })
  }

  // 1) 自动发现技能套件，并一键执行（异步 job -> 等待完成 -> 落盘 run）
  const initialSuites = await call('GET', '/api/eval/suites') as Array<{ suiteId: string; kind: string; triggerCaseCount?: number }>
  expect(initialSuites.find((s) => s.suiteId === 'skill-greeting')).toMatchObject({ kind: 'skill', triggerCaseCount: 2 })

  const skillJob = await call('POST', '/api/eval/suites/skill-greeting/run', { repeats: 2 }) as { id: string; status: string }
  await waitSuiteJob(stores, skillJob.id)
  const finishedSkillJob = await call('GET', `/api/eval/suites/jobs/${skillJob.id}`) as { status: string; runId?: string; triggerReport?: { accuracy: number } }
  expect(finishedSkillJob.status).toBe('succeeded')
  expect(finishedSkillJob.runId).toBeTruthy()
  expect(finishedSkillJob.triggerReport?.accuracy).toBe(1)

  // 2) 通过 Web API 新建管家套件 + PUT 编辑用例集 + PUT 配置回归绑定 + 一键跑离线管家套件
  await call('POST', '/api/eval/suites', {
    id: 'steward-smoke',
    title: '管家冒烟套件',
    kind: 'steward',
    config: { offline: true, repeats: 1 },
  })
  await call('PUT', '/api/eval/suites/steward-smoke/cases', {
    cases: [
      { id: 'st-1', title: '查订单需求', input: { text: '找一下订单导出需求' }, grader: { deterministic: [{ kind: 'min_length', min: 1 }] } },
      { id: 'st-2', title: '已停用用例', disabled: true, input: { text: '不会跑' }, grader: { deterministic: [{ kind: 'includes', value: 'IMPOSSIBLE' }] } },
    ],
  })
  const casesRes = await call('GET', '/api/eval/suites/steward-smoke/cases') as { cases: Array<{ id: string }> }
  expect(casesRes.cases).toHaveLength(2)

  await call('PUT', '/api/eval/suites/steward-smoke/bindings', {
    bindings: [{ kind: 'steward', targetId: '*', mode: 'advise', minPassPowK: 0.8 }],
  })
  const stJob = await call('POST', '/api/eval/suites/steward-smoke/run', { offline: true, autoEnqueueAnnotations: true }) as { id: string }
  await waitSuiteJob(stores, stJob.id)
  const doneStJob = await call('GET', `/api/eval/suites/jobs/${stJob.id}`) as { status: string; runId?: string }
  expect(doneStJob.status).toBe('succeeded')
  expect(doneStJob.runId).toBeTruthy()
  expect(await call('GET', `/api/eval/suites/steward-smoke/runs/${doneStJob.runId}`)).toMatchObject({
    snapshot: { executionMode: 'offline' },
    gate: { passed: false, minPassPowK: 1, status: 'inconclusive', warnings: expect.arrayContaining([expect.stringContaining('离线执行')]) },
  })
  const online = await startEvalSuiteJob(stores, resolver, 'steward-smoke', { offline: false, targetLabel: '线上模型' })
  await waitSuiteJob(stores, online.id)
  expect(online).toMatchObject({ status: 'failed', error: expect.stringContaining('明确选择离线评测') })
  expect(online.runId).toBeUndefined()
  expect(await call('GET', '/api/eval/suites/steward-smoke/runs')).toHaveLength(1)

  // 3) 人工标注队列：已自动抽样 + 再从 skill-greeting 抽样 + 人工标完 + 真实校准
  const annList1 = await call('GET', '/api/eval/annotations') as { items: Array<{ id: string }> }
  expect(annList1.items.length).toBeGreaterThanOrEqual(1)
  await call('POST', '/api/eval/annotations/sample', { suiteId: 'skill-greeting', runId: finishedSkillJob.runId, limit: 4 })
  const annList2 = await call('GET', '/api/eval/annotations') as { items: Array<{ id: string; judgeOutcome: 'pass' | 'fail' | 'insufficient' }> }
  expect(annList2.items.length).toBeGreaterThanOrEqual(3)
  for (const item of annList2.items) {
    await call('PATCH', `/api/eval/annotations/${item.id}`, {
      split: 'holdout',
      humanOutcome: item.judgeOutcome === 'pass' ? 'pass' : 'fail',
      humanNote: '人工抽检通过',
    })
  }
  const realCal = await call('POST', '/api/eval/annotations/calibrate', { thresholds: { minHoldoutSamples: 2 } }) as { sampleCount: number; report: { ready: boolean; holdout: { falseAcceptRate: number } } }
  expect(realCal.sampleCount).toBe(annList2.items.length)
  expect(realCal.report.ready).toBe(false)
  expect(realCal.report.holdout.falseAcceptRate).toBe(0)

  // 4) 变更回归联动：修改技能 greeting 触发变更事件 -> 列表可见 -> 一键触发回归任务 -> 触发准确率为满分也只记录离线验证
  const chg = await notifyEvalChange(stores, resolver, {
    targetKind: 'skill',
    targetId: 'greeting',
    actor: 'alice',
    reason: '调整触发词',
    summary: '编辑技能文件 skills/greeting/SKILL.md',
  })
  expect(chg?.matchedSuites.map((m) => m.suiteId)).toContain('skill-greeting')
  const eventsBefore = await call('GET', '/api/eval/change-events') as Array<{ id: string; matchedSuites: Array<{ suiteId: string; status: string }> }>
  expect(eventsBefore[0]!.matchedSuites[0]!.status).toBe('advised')

  const triggered = await call('POST', `/api/eval/change-events/${chg!.id}/run`, { suiteId: 'skill-greeting' }) as { jobs: Array<{ id: string }> }
  await waitSuiteJob(stores, triggered.jobs[0]!.id)
  const eventsAfter = await call('GET', '/api/eval/change-events') as Array<{ id: string; matchedSuites: Array<{ suiteId: string; status: string; gatePassed?: boolean }> }>
  expect(eventsAfter[0]!.matchedSuites.find((s) => s.suiteId === 'skill-greeting')).toMatchObject({ status: 'inconclusive', gatePassed: false })
  const stChange = await notifyEvalChange(stores, resolver, { targetKind: 'steward', targetId: 'main', summary: '评测条件变化' })
  const incomparable = await startEvalSuiteJob(stores, resolver, 'steward-smoke', { offline: true, repeats: 2, changeEventId: stChange!.id, baselineRunId: doneStJob.runId })
  await waitSuiteJob(stores, incomparable.id)
  const outcomes = await call('GET', '/api/eval/change-events') as Array<{ id: string; matchedSuites: unknown[] }>
  expect(outcomes.find(e => e.id === stChange!.id)?.matchedSuites).toContainEqual(expect.objectContaining({ suiteId: 'steward-smoke', status: 'inconclusive', gatePassed: false }))
})

it('workflow 基准沿用空间的角色路由、上下文策略和沙箱，可按次临时覆盖上下文策略；覆盖只收上下文两项且只对 workflow 套件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-eval-bench-config-'))
  roots.push(root)
  const stores = await initProject(root)
  // 档案没写 harness，要靠空间 roles 路由到 probe，否则会落到 mock；空间设成只给清单不附全文
  stores.config.roles = { dev: { harness: 'probe' } }
  stores.config.contextInline = { maxTokens: 0, maxFileTokens: 0 }
  // 空间里这条试用经验在真实运行中全部进对照组；基准照样注入，且不回写成败
  stores.config.lessons = { holdoutPercent: 100 }
  attachLessons(stores)
  const lesson = await stores.lessons!.upsert({ id: 'lesson-scope', title: '写权限边界提醒', body: '只写 report.md，不碰需求目录以外的文件', trigger: { roles: ['dev'], preventive: true },
    status: 'tentative', source: { kind: 'human' }, stats: { recalled: 0, helped: 0, hurt: 0 } }, { type: 'human', id: 'alice' }, '测试')
  await mkdir(stores.paths.workflows, { recursive: true })
  await writeFile(join(stores.paths.workflows, 'bench.workflow.mjs'), `export default ${JSON.stringify({ id: 'bench', title: '基准', version: '1', stages: [], nodes: [
    { kind: 'agent', session: 'fresh', id: 'write', title: '写报告', role: 'dev', prompt: '按需求写报告', inputs: [{ path: 'inputs/prd.md' }] },
  ] })}\n`)
  const prompts: string[] = []
  const probe: HarnessAdapter = { id: 'probe', displayName: 'probe', available: async () => ({ ok: true }), run: async (req) => { prompts.push(req.prompt); return { ok: true, finalText: '完成' } } }
  const specs: SandboxSpec[] = []
  const sandbox: SandboxProvider = { id: 'probe-sandbox', available: async () => ({ ok: true }), create: async (spec) => {
    specs.push(spec)
    return { id: `sb-${specs.length}`, provider: 'probe-sandbox', spec, spawn: () => { throw new Error('探针沙箱不启动进程') }, exec: async () => ({ code: 0, stdout: '', stderr: '' }), hostPath: (path) => path, dispose: async () => {} }
  } }
  const router = createRouter<Handler>()
  registerEvalRoutes((method, path, handler) => router.add(method, path, handler), async () => ({ stores, profiles: { dev: parseRoleProfile('写报告', 'dev') }, harnesses: { probe }, knowledge: [], sandbox }))
  const call = async (method: string, path: string, payload?: unknown) => {
    const url = new URL(path, 'http://localhost')
    const matched = router.match(method, url.pathname)
    if (!matched) throw new Error(`404 ${method} ${path}`)
    return matched.handler({ stores, request: fakeRequest(method, path, payload), response: {} as ServerResponse, url, params: matched.params })
  }
  const run = async (payload: Record<string, unknown>) => {
    const job = await call('POST', '/api/eval/suites/bench-ab/run', payload) as { id: string }
    await waitSuiteJob(stores, job.id)
    return await call('GET', `/api/eval/suites/jobs/${job.id}`) as { status: string; error?: string }
  }
  await call('POST', '/api/eval/suites', { id: 'bench-ab', title: '内联 A/B', kind: 'workflow', config: { workflowId: 'bench' } })
  await call('PUT', '/api/eval/suites/bench-ab/cases', { cases: [{ id: 'c1', title: '写报告', input: { title: '报告', prd: '# 需求\n正文独有标记 Q7' }, grader: { deterministic: [{ kind: 'field_assert', path: 'runStatus', op: 'equals', value: 'succeeded' }] } }] })

  const inherited = await run({})
  expect(inherited.status, inherited.error).toBe('succeeded')
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('inputs/prd.md')
  expect(prompts[0]).not.toContain('正文独有标记')
  expect(prompts[0]).toContain(lesson.body)
  expect(specs.length).toBeGreaterThan(0)

  const override = { contextInline: { maxTokens: 100000, maxFileTokens: 100000 } }
  const inline = await run({ config: override })
  expect(inline.status, inline.error).toBe('succeeded')
  expect(prompts[1]).toContain('正文独有标记 Q7')
  const runs = await call('GET', '/api/eval/suites/bench-ab/runs') as Array<{ targetLabel: string }>
  expect(runs.map((item) => item.targetLabel)).toContain(`bench@1 · ${JSON.stringify(override)}`)

  for (const config of [{ providers: { evil: { protocol: 'openai-chat', baseURL: 'https://example.invalid' } } }, { sandbox: { provider: 'local' } }, { contextInline: { maxTokens: -1 } }, { contextInline: { extra: 1 } }, { contextBudgetTokens: 0 }, []])
    await expect(call('POST', '/api/eval/suites/bench-ab/run', { config }), JSON.stringify(config)).rejects.toMatchObject({ status: 400 })
  await expect(call('POST', '/api/eval/suites/steward-x/run', { config: { contextBudgetTokens: 1000 } })).rejects.toMatchObject({ status: 400 })
  expect(prompts).toHaveLength(2)
  expect(await stores.lessons!.get(lesson.id)).toMatchObject({ status: 'tentative', stats: { recalled: 0, helped: 0, hurt: 0 } })
})

it('Web 技能和节点的配对运行可从套件历史读回，版本对比使用上次实际候选', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-web-paired-'))
  roots.push(root)
  const stores = await initProject(root)
  const skill = join(stores.paths.skills, 'greeting')
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: greeting\ndescription: 问候语\n---\n输出 hello。\n')
  const calls: string[] = []
  const mock: HarnessAdapter = {
    id: 'mock', displayName: 'mock', available: async () => ({ ok: true }),
    run: async (req, onEvent) => {
      calls.push(req.env?.MESHONAL_EVAL_WITH_SKILL ?? 'node')
      const usage = { inputTokens: 5, outputTokens: 3 }
      onEvent?.({ type: 'usage', usage })
      return { ok: true, finalText: 'hello', usage }
    },
  }
  const deps = async () => ({ stores, profiles: { dev: { role: 'dev', title: '开发', description: '', instructions: '', harness: { harness: 'mock' }, skills: ['greeting'], writeScope: ['**'] } }, harnesses: { mock }, knowledge: [] })
  const { listSuiteRuns, saveSuiteCasesJsonl, saveSuiteManifest } = await import('@meshonal/core')
  for (const kind of ['skill', 'node'] as const) {
    const suiteId = kind === 'skill' ? 'skill-greeting' : 'node-dev'
    const dir = join(stores.meshonalDir, 'evals', 'suites', suiteId)
    await saveSuiteManifest(dir, { id: suiteId, title: suiteId, kind, config: { role: 'dev', skillName: 'greeting' } })
    await saveSuiteCasesJsonl(join(dir, 'cases.jsonl'), [{ id: 'hello', title: '问候', input: { prompt: '请问好' }, grader: { deterministic: [{ kind: 'includes', value: 'hello' }] } }])
    if (kind === 'skill') {
      const missing = await startEvalSuiteJob(stores, deps, suiteId, { mode: 'version_compare' })
      await waitSuiteJob(stores, missing.id)
      expect(missing).toMatchObject({ status: 'failed', error: expect.stringContaining('历史技能评测') })
      expect(calls).toHaveLength(0)
    }
    const job = await startEvalSuiteJob(stores, deps, suiteId)
    await waitSuiteJob(stores, job.id)
    expect(job, job.error).toMatchObject({ status: 'succeeded', gate: { passed: false } })
    const runs = await listSuiteRuns(dir)
    expect(runs.map(r => r.id).sort()).toEqual([job.baselineRunId, job.runId].sort())
    expect(runs.find(r => r.id === job.runId)?.gate).toMatchObject({ passed: false, baselineRunId: job.baselineRunId })
    expect(runs.every(r => r.summary.avgTokensPerTrial === 8 && r.snapshot.executionMode === 'simulated')).toBe(true)
    if (kind === 'skill') {
      expect(calls).toEqual(['0', '1'])
      const next = await startEvalSuiteJob(stores, deps, suiteId, { mode: 'version_compare', baselineRunId: job.runId })
      await waitSuiteJob(stores, next.id)
      expect(next).toMatchObject({ status: 'succeeded', baselineRunId: job.runId, comparison: { baselineRunId: job.runId } })
      expect(calls).toEqual(['0', '1', '1'])
      expect(await listSuiteRuns(dir)).toHaveLength(3)
    }
  }
})
