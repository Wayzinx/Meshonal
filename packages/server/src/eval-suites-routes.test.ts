import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { createSimpleTrace, initProject, runEvalSuite } from '@meshonal/core'
import { registerEvalRoutes } from './eval-routes.js'
import { createRouter } from './router.js'
import type { Handler } from './routes.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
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
  const root = await mkdtemp(join(tmpdir(), 'takt-eval-suites-route-'))
  roots.push(root)
  const stores = await initProject(root)
  await stores.workspaces.createRequirement({ id: 'REQ-001', title: '订单导出' })
  await stores.runs.create(
    { runId: 'run-reg-001', workflowId: 'delivery', workflowVersion: '1', requirementId: 'REQ-001', status: 'failed', startedAt: new Date().toISOString(), nodes: {}, args: {}, expansions: [] },
    { id: 'delivery', title: '交付流水线', version: '1', stages: [], nodes: [] },
  )

  // 预写入两次套件运行，测试列表、详情与 A/B 对比
  const suiteOut = join(stores.taktDir, 'evals', 'suites', 'mini-delivery')
  const suiteDef = {
    id: 'mini-delivery', title: '迷你交付套件', kind: 'workflow' as const,
    cases: [1, 2, 3].map((i) => ({ id: `c${i}`, title: `用例 ${i}`, input: {}, grader: { deterministic: [{ kind: 'includes' as const, value: 'OK' }] } })),
  }
  const runA = await runEvalSuite(suiteDef, async (tc) => ({ text: tc.id === 'c3' ? 'BAD' : 'OK', trace: createSimpleTrace({ source: 'workflow', name: tc.id, usage: { inputTokens: 100, outputTokens: 20 } }) }), { outDir: suiteOut, targetLabel: 'v1' })
  const runB = await runEvalSuite(suiteDef, async (tc) => ({ text: 'OK', trace: createSimpleTrace({ source: 'workflow', name: tc.id, usage: { inputTokens: 90, outputTokens: 20 } }) }), { outDir: suiteOut, targetLabel: 'v2' })

  const router = createRouter<Handler>()
  registerEvalRoutes((method, path, handler) => router.add(method, path, handler), async () => ({ stores, profiles: {}, harnesses: {}, knowledge: [] }))

  const call = async (method: string, path: string, payload?: unknown) => {
    const url = new URL(path, 'http://localhost')
    const matched = router.match(method, url.pathname)
    if (!matched) throw new Error(`404 ${method} ${path}`)
    return matched.handler({ stores, request: fakeRequest(method, path, payload), response: {} as ServerResponse, url, params: matched.params })
  }

  // 1) Trace 一键沉淀为回归用例
  const exported = await call('POST', '/api/eval/traces/export-case', { runId: 'run-reg-001', suiteId: 'wf-regressions', title: '失败轨迹回归' }) as { suiteId: string; evalCase: { id: string; title: string } }
  expect(exported.suiteId).toBe('wf-regressions')
  expect(exported.evalCase.title).toBe('失败轨迹回归')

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
})
