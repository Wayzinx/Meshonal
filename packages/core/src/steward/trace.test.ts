import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initProject } from '../store/project.js'
import { createCommandRegistry } from '../commands/index.js'
import { StewardAgent } from './agent.js'
import { messageLabSource } from '../eval/lab-source.js'
import { replayInput } from '../eval/lab-plan.js'
import type { StewardDeps } from './contracts.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

it('管家回复自动记录真实 usage、recipeKey 与结构化 Trace，并支持点踩同步与 Bad Case 导出', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-steward-trace-'))
  roots.push(root)
  const stores = await initProject(join(root, 'shop'), { name: 'shop' })
  await stores.workspaces.createRequirement({ id: 'REQ-001', title: '订单退款' })

  const deps: StewardDeps = {
    dataDir: (user) => join(root, '.steward', user),
    spaces: async () => [{ id: 'shop', name: 'shop', requirements: 1, active: 1, blocked: 0, delivered: 0, attention: 0, running: 0, weekTokens: 0, weekCostUsd: 0 }],
    open: async () => ({
      id: 'shop', name: 'shop', dir: join(root, 'shop'), stores,
      commands: createCommandRegistry([]),
      workflows: { get: async () => { throw new Error('unused') }, rollback: async () => undefined },
      postToLead: async () => '', onChat: () => () => {},
    }),
    chat: async () => ({
      message: { role: 'assistant', content: '订单退款需求目前正常推进。' },
      stopReason: 'end',
      usage: { inputTokens: 320, outputTokens: 45, costUsd: 0.002 },
    }),
  }

  const agent = new StewardAgent(deps, 'alice')
  try {
    const reply = await agent.ask({ text: '订单退款到哪了？' })
    expect(reply.status).toBe('done')
    expect(reply.usage).toEqual({ inputTokens: 320, outputTokens: 45, costUsd: 0.002 })
    expect(reply.recipeKey).toHaveLength(16)
    expect(reply.traceId).toBe(`steward-${reply.id}`)
    expect(reply.durationMs).toBeGreaterThanOrEqual(0)

    const trace = await agent.getTrace(reply.id)
    const origin = { kind: 'message', scope: 'personal', threadId: reply.threadId, messageId: reply.id } as const
    const { context } = await messageLabSource(agent.store, origin)
    const step = context.steps[0]!
    expect(step).toMatchObject({ level: 'model', recipeKey: reply.recipeKey, output: { content: reply.text } })
    const input = replayInput(context, step)
    expect(input.messages.some(m => m.role === 'user' && m.content.includes('订单退款到哪了'))).toBe(true)
    expect(input.tools?.length).toBeGreaterThan(0)
    await expect(messageLabSource(agent.store, { ...origin, threadId: 'bad' })).rejects.toThrow('会话不存在')
    expect(trace).toBeDefined()
    expect(trace!.usage).toEqual({ inputTokens: 320, outputTokens: 45, costUsd: 0.002 })
    expect(trace!.usageEstimated).toBeUndefined()
    expect(trace!.spans.some((s) => s.kind === 'llm')).toBe(true)

    await agent.feedback(reply.id, 'down', 'missed')
    const updatedTrace = await agent.getTrace(reply.id)
    expect(updatedTrace!.scores).toMatchObject([{ name: 'human_feedback', pass: false, reason: 'missed' }])

    const regCase = await agent.exportTraceCase(reply.id, { id: 'bad-1', title: '点踩回流用例' })
    expect(regCase.source).toMatchObject({ kind: 'trace', traceId: reply.traceId })
    expect(regCase.input).toMatchObject({ text: '订单退款到哪了？' })

    const fail = vi.spyOn(agent.store, 'saveReplayContext').mockRejectedValueOnce(new Error('写入失败'))
    const follow = await agent.ask({ text: '继续检查订单退款。' })
    expect(fail).toHaveBeenCalled()
    expect(follow.status).toBe('done')
    const fallback = await messageLabSource(agent.store, { ...origin, threadId: follow.threadId, messageId: follow.id })
    expect(fallback.context.steps[0]?.level).toBe('events')
  } finally {
    await agent.drain()
    agent.close()
  }
})
