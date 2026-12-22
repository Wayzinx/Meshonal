import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, defineWorkflow, human, script } from '../dsl.js'
import { createLeadRuntime } from '../lead/index.js'
import { initProject } from '../store/project.js'
import type { AgentProfile, HarnessAdapter } from '../types.js'
import { createEngine } from './index.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

it('human 节点审批/回答后自动物化 decisions/human/*.json 并注入下游 agent prompt，不再因缺 decisions/** 卡死', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-human-decision-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '决策落盘' })).id
  const seenPrompts: string[] = []
  const mock: HarnessAdapter = {
    id: 'mock', displayName: 'mock', available: async () => ({ ok: true }),
    run: async (req) => { seenPrompts.push(req.prompt); return { ok: true, finalText: '已按批准执行' } },
  }
  const profile: AgentProfile = { role: 'qa', title: 'QA', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] }
  const wf = defineWorkflow({
    id: 'decision-flow', title: '审批续推', version: '1', stages: [],
    nodes: [
      human({ id: 'confirm-scope', title: '确认测试范围', form: 'approve', ask: '是否确认范围？' }),
      agent({ id: 'execute', title: '执行测试', role: 'qa', needs: ['confirm-scope'], inputs: [{ path: 'decisions/**' }], prompt: '执行已确认测试' }),
    ],
  })
  const engine = createEngine({ stores, profiles: { qa: profile }, harnesses: { mock }, knowledge: [] })
  const first = await engine.start({ requirementId, workflow: wf })
  expect(first.status).toBe('waiting_human')
  const [item] = await stores.attention.list({ pending: true })
  await stores.attention.answer(item!.requestId, { decision: 'approve', answer: '确认执行 QA 环境', by: { type: 'human', id: 'demo-owner' } })
  const second = await engine.resume(first.runId, wf)
  expect(second.status, second.nodes.execute?.error).toBe('succeeded')
  const decisionPath = `decisions/human/${first.runId}/confirm-scope.json`
  const saved = JSON.parse((await stores.workspaces.readArtifact({ workspace: requirementId, path: decisionPath }))!.toString())
  expect(saved).toMatchObject({ schema: 'meshonal.human-decision', nodeId: 'confirm-scope', decision: 'approve', answer: '确认执行 QA 环境' })
  expect(seenPrompts[0]).toContain('本运行已确认的人工决策')
  expect(seenPrompts[0]).toContain('confirm-scope')
  expect(seenPrompts[0]).toContain('确认执行 QA 环境')
})

it('选项待办的备注随人工决策进下游：节点结果、决策文件和下游 prompt 都能读到，选项原文不变', async () => {
  // 真实场景：复测门只有「已修复，开始复测 / 暂不修复」两个选项，提示却让人"在备注里附修复 MR"——
  // 之前选项表单收不了备注，复测节点只能看到一句"已修复"，不知道修的是什么、部署在哪。
  const root = await mkdtemp(join(tmpdir(), 'meshonal-choice-note-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '复测备注' })).id
  const seenPrompts: string[] = []
  const mock: HarnessAdapter = {
    id: 'mock', displayName: 'mock', available: async () => ({ ok: true }),
    run: async (req) => { seenPrompts.push(req.prompt); return { ok: true, finalText: '已复测' } },
  }
  const profile: AgentProfile = { role: 'qa', title: 'QA', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] }
  const seenResults: unknown[] = []
  const wf = defineWorkflow({
    id: 'retest-flow', title: '复测', version: '1', stages: [],
    nodes: [
      human({ id: 'monitor-fix', title: '等待修复', form: 'choice', choices: ['已修复，开始复测', '暂不修复'], ask: '修好了吗？' }),
      agent({ id: 'retest', title: '复测', role: 'qa', needs: ['monitor-fix'],
        when: (ctx) => { seenResults.push(ctx.resultOf('monitor-fix')); return (ctx.resultOf('monitor-fix') as { answer?: string }).answer === '已修复，开始复测' },
        prompt: '按人工回复复测' }),
    ],
  })
  const engine = createEngine({ stores, profiles: { qa: profile }, harnesses: { mock }, knowledge: [] })
  const first = await engine.start({ requirementId, workflow: wf })
  expect(first.status).toBe('waiting_human')
  const [item] = await stores.attention.list({ pending: true })
  const note = '修复已随 MR !123 部署到 QA，lane=boe_fix'
  await stores.attention.answer(item!.requestId, { decision: 'choice', answer: '已修复，开始复测', note, by: { type: 'human', id: 'demo-owner' } })
  const second = await engine.resume(first.runId, wf)
  expect(second.status, second.nodes.retest?.error).toBe('succeeded')
  expect(second.nodes['monitor-fix']?.result).toEqual({ decision: 'choice', answer: '已修复，开始复测', note })
  expect(seenResults[0]).toMatchObject({ answer: '已修复，开始复测', note })
  const saved = JSON.parse((await stores.workspaces.readArtifact({ workspace: requirementId, path: `decisions/human/${first.runId}/monitor-fix.json` }))!.toString())
  expect(saved).toMatchObject({ decision: 'choice', answer: '已修复，开始复测', note })
  expect(seenPrompts[0]).toContain('本运行已确认的人工决策')
  expect(seenPrompts[0]).toContain(note)
  const [answered] = await stores.events.read(first.runId, { types: ['human.answered'] })
  expect(answered!.data).toMatchObject({ answer: '已修复，开始复测', note })
})

it('并发分支运行中回答预算追加待办时，不再死锁在 waiting_human', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-budget-wake-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '预算并发唤醒' })).id
  let releaseBranch!: () => void
  let enteredBranch!: () => void
  const branchEntered = new Promise<void>((r) => { enteredBranch = r })
  const branchWait = new Promise<void>((r) => { releaseBranch = r })
  const mock: HarnessAdapter = {
    id: 'mock', displayName: 'mock', capabilities: { usage: true }, available: async () => ({ ok: true }),
    run: async () => ({ ok: true, finalText: 'done', usage: { inputTokens: 120, outputTokens: 20 } }),
  }
  const profile: AgentProfile = { role: 'dev', title: 'dev', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] }
  const wf = defineWorkflow({
    id: 'budget-wake', title: '预算并发', version: '1', stages: [],
    nodes: [
      agent({ id: 'a', title: '耗尽预算节点', role: 'dev', prompt: 'burn' }),
      script({ id: 'b', title: '并发慢分支', run: async () => { enteredBranch(); await branchWait } }),
      script({ id: 'c', title: '后续节点', needs: ['a', 'b'], run: async () => {} }),
    ],
  })
  const engine = createEngine({ stores, profiles: { dev: profile }, harnesses: { mock }, knowledge: [] })
  const running = engine.start({ requirementId, workflow: wf, budget: { tokens: 100 } })
  await branchEntered
  let budgetItem = (await stores.attention.list({ pending: true })).find((i) => i.kind === 'budget')
  for (let i = 0; i < 40 && !budgetItem; i++) {
    await new Promise((r) => setTimeout(r, 25))
    budgetItem = (await stores.attention.list({ pending: true })).find((i) => i.kind === 'budget')
  }
  expect(budgetItem).toBeDefined()
  await stores.attention.answer(budgetItem!.requestId, { decision: 'choice', answer: '追加 50% 预算', by: { type: 'human', id: 'owner' } })
  expect(engine.notifyAnswered!(budgetItem!.runId)).toBe(true)
  releaseBranch()
  const finalState = await running
  expect(finalState.status).toBe('succeeded')
  expect(finalState.nodes.c?.status).toBe('succeeded')
})

it('开启 autoContinueOnAttention 时，人工回答 Lead 待办后自动触发下一轮 Lead 推进', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-lead-auto-'))
  roots.push(root)
  const stores = await initProject(root)
  stores.config.lead = { harness: { harness: 'mock' } }
  const req = await stores.workspaces.createRequirement({ title: '自动续推' })
  await stores.chat.addMembers(req.id, [{ id: 'alice', kind: 'human', name: 'Alice' }])
  let turn = 0
  const mock: HarnessAdapter = {
    id: 'mock', displayName: 'mock', capabilities: { structuredOutput: true }, available: async () => ({ ok: true }),
    run: async () => {
      turn++
      if (turn === 1) return { ok: true, finalText: '', structured: { reply: '请确认区服', actions: [{ type: 'request_human', to: 'alice', ask: '目标区服是什么？', form: 'answer' }] } }
      return { ok: true, finalText: '', structured: { reply: '收到区服，继续推进', actions: [{ type: 'reply', text: '已收到区服一，开始后续步骤' }] } }
    },
  }
  const lead = createLeadRuntime({
    stores,
    harnesses: { mock },
    profiles: {},
    autoContinueOnAttention: true,
    engineFactory: (deps) => createEngine({ ...deps, knowledge: [] }),
  })
  const msg = await stores.chat.post(req.id, { author: { type: 'human', id: 'alice' }, kind: 'text', text: '@lead 启动', mentions: ['lead'] })
  await lead.onMessage(req.id, msg)
  const [pending] = await stores.attention.list({ pending: true })
  expect(pending).toBeDefined()
  const answered = await stores.attention.answer(pending!.requestId, { answer: '怀旧一区', by: { type: 'human', id: 'alice' } })
  await lead.onAttention(answered)
  await lead.drain()
  expect(turn).toBe(2)
  const messages = await stores.chat.list(req.id)
  expect(messages.some((m) => m.text.includes('已收到区服一'))).toBe(true)
})
