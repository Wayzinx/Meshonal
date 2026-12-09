import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createCommandRegistry } from '../commands/index.js'
import { script } from '../dsl.js'
import { createEngine } from '../engine/index.js'
import { initProject } from '../store/project.js'
import { leadContext } from './context.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

it('只列 Lead 能调的命令且写成字段清单；Lead 回复前看过的系统长消息只留开头，之后的和人的消息保留全文；产物写成 path@版本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-lead-context-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirement = await stores.workspaces.createRequirement({ title: '上下文' })
  await createEngine({ stores, profiles: {}, harnesses: {}, knowledge: [] }).start({ requirementId: requirement.id, workflow: { id: 'main', title: '流程', version: '1', stages: [], nodes: [
    script({ id: 'write', title: '写', outputs: [{ path: 'spec.md', kind: 'spec' }], run: async (ctx) => { await writeFile(join(ctx.workspaceDir, 'spec.md'), '规格') } }),
  ] } })
  const human = { type: 'human' as const, id: 'alice' }
  const system = { type: 'system' as const, id: 'lead' }
  const old = `command：成功；${'旧'.repeat(3000)}`
  const fresh = `command：成功；${'新'.repeat(3000)}`
  await stores.chat.post(requirement.id, { author: human, kind: 'text', text: `@lead ${'长'.repeat(1000)}` })
  await stores.chat.post(requirement.id, { author: system, kind: 'system', text: old })
  await stores.chat.post(requirement.id, { author: { type: 'agent', role: 'lead', harness: 'mock' }, kind: 'text', text: '看过了' })
  await stores.chat.post(requirement.id, { author: system, kind: 'system', text: fresh })
  const trigger = await stores.chat.post(requirement.id, { author: human, kind: 'text', text: '@lead 继续' })
  const context = await leadContext(stores, requirement.id, trigger, { commands: createCommandRegistry({ stores, audit: async () => {} }).list() })
  const commands = context.slice(context.indexOf('命令清单：'), context.indexOf('以下状态'))
  expect(commands).toContain('- run.status（运行状态）：{ runId: string }')
  expect(commands).toContain('- attention.list（待办列表）：{ requirementId?: string, pending?: boolean }')
  expect(commands).toContain('override?: { tier: "T0" | "T1" | "T2" | "T3", reason: string }')
  expect(commands).toContain('- goal.progress（登记目标进展）')
  expect(commands).not.toContain('run.start')
  expect(commands).not.toContain('"type":"object"')
  expect(context).toContain(`${old.slice(0, 400)}…（共 ${old.length} 字，之前的回合已给过全文，需要时用读命令重查）`)
  expect(context).not.toContain('旧'.repeat(400))
  expect(context).toContain(fresh)
  expect(context).toContain('长'.repeat(1000))
  expect(context).toMatch(/#\d+ \S+ lead：看过了/)
  expect(context).toContain('"outputs":["spec.md@v1"]')
})

it('leadContext 优先使用需求的 primaryRunId / primaryWorkflowId，不被后启动的辅助子流程顶掉', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-lead-primary-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirement = await stores.workspaces.createRequirement({ title: '主流程识别' })
  await stores.workspaces.updateRequirement(requirement.id, { primaryWorkflowId: 'main-flow', primaryRunId: 'run-main' })
  await stores.runs.create({
    runId: 'run-main', requirementId: requirement.id, workflowId: 'main-flow', workflowVersion: '1', status: 'failed',
    startedAt: '2026-11-24T03:00:00.000Z', args: {}, expansions: [],
    nodes: { 'release-check': { id: 'release-check', status: 'blocked', attempts: 1, outputs: [], error: 'worktree fail' } },
  }, { id: 'main-flow', title: '主流程', version: '1', leadInstructions: '严格沿主流程推进', stages: [{ id: 'release', title: '准出' }],
    nodes: [{ id: 'release-check', kind: 'agent', title: '准出检查', stage: 'release', needs: [] }] })
  await stores.runs.create({
    runId: 'run-score', requirementId: requirement.id, workflowId: 'flow-scorecard', workflowVersion: '1', status: 'succeeded',
    startedAt: '2026-11-24T09:00:00.000Z', args: {}, expansions: [],
    nodes: { score: { id: 'score', status: 'succeeded', attempts: 1, outputs: [] } },
  }, { id: 'flow-scorecard', title: '记分卡', version: '1', stages: [{ id: 'score', title: '生成记分卡' }],
    nodes: [{ id: 'score', kind: 'script', title: '记分卡', stage: 'score', needs: [] }] })
  const trigger = await stores.chat.post(requirement.id, { author: { type: 'human', id: 'alice' }, kind: 'text', text: '@lead 进度如何' })
  const context = await leadContext(stores, requirement.id, trigger)
  expect(context).toContain('严格沿主流程推进')
  expect(context).toContain('"title":"准出"')
  expect(context).not.toContain('"title":"生成记分卡"')
})
