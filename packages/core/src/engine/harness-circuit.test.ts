import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, defineWorkflow, review, script } from '../dsl.js'
import { initProject } from '../store/project.js'
import type { AgentProfile, HarnessAdapter, HarnessResult } from '../types.js'
import { WriteGuard } from './guard.js'
import { checkHarnessCircuit, listHarnessHealth, recordHarnessFailure, recordHarnessSuccess, resetHarnessCircuit } from './harness-circuit.js'
import { harnessEnvFailure } from './harness-failure.js'
import { createEngine } from './index.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

it('认证失败首错即熔断，同一次运行后续节点直接跳过失效主 harness', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-circuit-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '熔断测试' })).id
  const calls: string[] = []
  const mk = (id: string, fn: () => Promise<HarnessResult>): HarnessAdapter => ({
    id, displayName: id, available: async () => ({ ok: true }),
    run: async () => { calls.push(id); return fn() },
  })
  const profile: AgentProfile = {
    role: 'pm', title: '产品', description: '', instructions: '', skills: [], writeScope: ['**'],
    harness: { harness: 'claude-code', fallback: [{ harness: 'codex' }] },
  }
  const wf = defineWorkflow({
    id: 'circuit-test', title: '熔断', version: '1', stages: [],
    nodes: [
      agent({ id: 'n1', title: '步骤1', role: 'pm', prompt: 'p1' }),
      agent({ id: 'n2', title: '步骤2', role: 'pm', needs: ['n1'], prompt: 'p2' }),
      agent({ id: 'n3', title: '步骤3', role: 'pm', needs: ['n2'], prompt: 'p3' }),
    ],
  })
  const engine = createEngine({
    stores,
    profiles: { pm: profile },
    harnesses: {
      'claude-code': mk('claude-code', async () => ({ ok: false, finalText: '', error: 'Failed to authenticate: OAuth session expired' })),
      codex: mk('codex', async () => ({ ok: true, finalText: 'ok' })),
    },
    knowledge: [],
  })
  const state = await engine.start({ requirementId, workflow: wf })
  expect(state.status).toBe('succeeded')
  // n1 尝试 claude-code 失败后切 codex；n2、n3 直接熔断跳过 claude-code
  expect(calls).toEqual(['claude-code', 'codex', 'codex', 'codex'])
  const health = await listHarnessHealth(stores.meshonalDir)
  expect(health.find((h) => h.harness === 'claude-code')?.state).toBe('open')
  expect(health.find((h) => h.harness === 'codex')?.totalSuccesses).toBe(3)
  await resetHarnessCircuit(stores.meshonalDir, 'claude-code')
  const afterReset = await listHarnessHealth(stores.meshonalDir)
  expect(afterReset.find((h) => h.harness === 'claude-code')).toBeUndefined()
})

it('识别 Incomplete Codex stream 与 Provider 协议不匹配为环境错误', () => {
  expect(harnessEnvFailure('Incomplete Codex stream: missing terminal turn.completed event')).toBe('服务连接中断')
  expect(harnessEnvFailure('Process timeout after 1800000ms\nProcess terminated by SIGTERM\nsign in\n401')).toBe('调用超时')
  expect(harnessEnvFailure('ACP 运行超时（timeout），请增大 timeoutMs 或检查 agent\n401 sign in')).toBe('调用超时')
  expect(harnessEnvFailure('Native request timed out after 30000ms\n401')).toBe('调用超时')
  expect(harnessEnvFailure('Provider request failed; check address, credentials and request configuration')).toBe('Provider 配置或服务不可用')
  expect(harnessEnvFailure('harness codex 不支持 provider 协议 openai-chat（local-gpt）')).toBe('Provider 配置或服务不可用')
})

it('WriteGuard 豁免 .meshonal/cache、.meshonal/goals、.meshonal/channels 平台元数据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-guard-meta-'))
  roots.push(root)
  await mkdir(join(root, '.meshonal/cache'), { recursive: true })
  await mkdir(join(root, '.meshonal/goals'), { recursive: true })
  await mkdir(join(root, '.meshonal/channels/feishu'), { recursive: true })
  const guard = new WriteGuard(root)
  const finish = await guard.begin({ profile: [] })
  await writeFile(join(root, '.meshonal/cache/models-dev.json'), '{"ok":true}')
  await writeFile(join(root, '.meshonal/goals/REQ-1.drive.json'), '{"enabled":true}')
  await writeFile(join(root, '.meshonal/channels/feishu/deliveries.json'), '[]')
  expect((await finish()).paths).toEqual([])
})

it('review 节点声明 Markdown 评审报告时同步落盘，不再因缺少必需产物卡死', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-review-md-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '评审报告' })).id
  const mock: HarnessAdapter = {
    id: 'mock', displayName: 'mock', capabilities: { structuredOutput: true },
    available: async () => ({ ok: true }),
    run: async () => ({ ok: true, finalText: '', structured: { verdict: 'approve', summary: '一致', issues: [] } }),
  }
  const profiles: Record<string, AgentProfile> = {
    author: { role: 'author', title: 'author', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] },
    reviewer: { role: 'reviewer', title: 'reviewer', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] },
  }
  const wf = defineWorkflow({
    id: 'rev-md', title: '评审', version: '1', stages: [],
    nodes: [
      script({ id: 'gen', title: '生成', outputs: [{ path: 'reports/selftest.md', kind: 'report' }], run: async (ctx) => { await mkdir(join(ctx.workspaceDir, 'reports'), { recursive: true }); await writeFile(join(ctx.workspaceDir, 'reports/selftest.md'), '# ok') } }),
      review({ id: 'report-review', title: '报告复核', needs: ['gen'], target: ['reports/selftest.md'], author: { role: 'author' }, reviewers: [{ role: 'reviewer' }], maxRounds: 1, onExhausted: 'fail', outputs: [{ path: 'reports/report-review.md', kind: 'review' }] }),
    ],
  })
  const state = await createEngine({ stores, profiles, harnesses: { mock }, knowledge: [] }).start({ requirementId, workflow: wf })
  expect(state.status, state.nodes['report-review']?.error).toBe('succeeded')
  const md = (await stores.workspaces.readArtifact({ workspace: requirementId, path: 'reports/report-review.md' }))?.toString()
  expect(md).toContain('状态：通过')
  expect(md).toContain('一致')
})

it('厂商给了恢复时间：首错即熔断到恢复时间加宽限，不受 60 分钟上限；成功后清掉', async () => {
  const meshonalDir = await mkdtemp(join(tmpdir(), 'meshonal-circuit-reset-'))
  roots.push(meshonalDir)
  const target = { harness: 'codex' }
  const now = Date.parse('2026-12-02T06:00:00Z')
  const at = now + 3 * 3_600_000
  const entry = await recordHarnessFailure(meshonalDir, target, '额度用完或被限流', 'try again in 3 hours', now, { at, source: 'message' })
  expect(entry).toMatchObject({ state: 'open', consecutiveFailures: 1, resetAt: new Date(at).toISOString(), resetSource: 'message', openUntil: new Date(at + 60_000).toISOString() })
  expect(await checkHarnessCircuit(meshonalDir, target, now + 3_600_000)).toMatchObject({ open: true, resetAt: at + 60_000 })
  expect(await checkHarnessCircuit(meshonalDir, target, at + 60_001)).toMatchObject({ open: false })

  await recordHarnessSuccess(meshonalDir, target, 10, at + 120_000)
  expect((await listHarnessHealth(meshonalDir))[0]).not.toHaveProperty('resetAt')
})

it('恢复时间只对会自己恢复的失败生效：认证失败带了时间也按原策略', async () => {
  const meshonalDir = await mkdtemp(join(tmpdir(), 'meshonal-circuit-reset-'))
  roots.push(meshonalDir)
  const now = Date.now()
  const entry = await recordHarnessFailure(meshonalDir, { harness: 'claude-code' }, '登录或认证失败', 'expired', now, { at: now + 7_200_000, source: 'message' })
  expect(entry.resetAt).toBeUndefined()
  expect(entry.openUntil).toBe(new Date(now + 15 * 60_000).toISOString())
  expect((await checkHarnessCircuit(meshonalDir, { harness: 'claude-code' }, now + 1)).resetAt).toBeUndefined()
})
