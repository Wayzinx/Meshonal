import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, defineWorkflow } from '../dsl.js'
import { createEngine } from '../engine/index.js'
import { createLessonRecall, createLessonStore, learnFromRun } from '../lessons/index.js'
import { initProject } from '../store/project.js'
import type { AgentProfile, HarnessAdapter } from '../types.js'
import { analyzeSpaceRsi, runRsiAction } from './index.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

it('打破经验自晋升死锁：预防性经验在首轮无报错反馈时即可召回并累计 helped 转正', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-rsi-lessons-'))
  roots.push(root)
  const store = createLessonStore({ dir: join(root, 'lessons') })
  await store.upsert({
    id: 'lesson-preventive',
    title: '写权限边界提醒',
    body: '只在 requirements/** 下写出报告',
    trigger: { roles: ['qa'], paths: ['requirements/**'], signatures: ['writeScope'], preventive: true },
    status: 'tentative',
    source: { kind: 'bottleneck' },
    stats: { recalled: 0, helped: 0, hurt: 0 },
  }, { type: 'system', id: 'test' }, 'seed')

  const recall = createLessonRecall({ store, config: { holdoutPercent: 0 } })
  // 首轮执行无 feedback：预防性经验仍能命中并累计 5 次 helped 自动转正 active
  for (let i = 0; i < 5; i++) {
    const res = await recall.recall({ runId: `r-${i}`, nodeId: 'exec', role: 'qa', paths: ['requirements/REQ-1/reports/**'] })
    expect(res.lessons.map((l) => l.id)).toEqual(['lesson-preventive'])
    await recall.record({ runId: `r-${i}`, nodeId: 'exec', ids: ['lesson-preventive'], holdout: false, outcome: 'helped' })
  }
  expect((await store.get('lesson-preventive'))?.status).toBe('active')
})

it('analyzeSpaceRsi 跨运行挖掘卡点，并支持一键提炼经验、沉淀决策到知识库与开启持续推进', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-rsi-miner-'))
  roots.push(root)
  const stores = await initProject(root)
  const req = await stores.workspaces.createRequirement({ title: 'DataLeap 自测' })

  const mock: HarnessAdapter = {
    id: 'mock', displayName: 'mock', available: async () => ({ ok: true }),
    run: async () => ({ ok: true, finalText: 'BLOCKED_NOT_EXECUTED: 执行0，范围未封口' }),
  }
  const profile: AgentProfile = { role: 'qa', title: 'QA', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] }
  const wf = defineWorkflow({
    id: 'selftest', title: '自测', version: '1', stages: [],
    nodes: [agent({ id: 'execute', title: '执行', role: 'qa', prompt: '执行' })],
  })
  const state = await createEngine({ stores, profiles: { qa: profile }, harnesses: { mock }, knowledge: [] }).start({ requirementId: req.id, workflow: wf })
  // 追加一条结构化输出修复和一条人工回答，模拟真实空间历史
  await stores.events.append(state.runId, { type: 'output.invalid', actor: { type: 'system', id: 'engine' }, nodeId: 'execute', data: { attempt: 1, errors: ['缺少 field summary'], excerpt: '{}' } })
  await stores.events.append(state.runId, { type: 'output.repaired', actor: { type: 'system', id: 'engine' }, nodeId: 'execute', data: { attempts: 1 } })
  const att = await stores.attention.create({ requestId: 'r-q1', runId: state.runId, nodeId: 'execute', requirementId: req.id, ask: 'QA 夹具表是什么？', form: 'answer' })
  await stores.attention.answer(att.requestId, { answer: 'qa_table_01', by: { type: 'human', id: 'demo-owner' } })

  const snap = await analyzeSpaceRsi(stores)
  expect(snap.runsAnalyzed).toBe(1)
  expect(snap.metrics.hollowRuns).toBe(1)
  expect(snap.findings.some((f) => f.category === 'workflow' && f.severity === 'critical')).toBe(true)
  expect(snap.findings.some((f) => f.category === 'knowledge')).toBe(true)
  expect(snap.findings.some((f) => f.category === 'skill')).toBe(true)

  // 一键提炼卡点经验
  const lessonStore = createLessonStore({ dir: join(stores.paths.knowledge, 'lessons') })
  const enriched = { ...stores, lessons: lessonStore }
  const harvested = await runRsiAction(enriched, 'harvest_lessons', { type: 'human', id: 'demo-owner' })
  expect(harvested.record.status).toBe('applied')
  expect((await lessonStore.list()).some((l) => l.source.kind === 'bottleneck')).toBe(true)

  // 一键沉淀决策到知识库
  const seeded = await runRsiAction(enriched, 'seed_kb_from_decisions', { type: 'human', id: 'demo-owner' })
  const kbContent = await readFile(join(stores.paths.knowledge, 'rsi-decisions.md'), 'utf8')
  expect(kbContent).toContain('qa_table_01')
  expect(seeded.snapshot.metrics.knowledgeDocCount).toBeGreaterThanOrEqual(1)
  expect(seeded.snapshot.history.length).toBeGreaterThanOrEqual(2)

  // 验证 learnFromRun 幂等不重复写入
  expect(await learnFromRun({ stores: enriched, runId: state.runId })).toEqual([])
})
