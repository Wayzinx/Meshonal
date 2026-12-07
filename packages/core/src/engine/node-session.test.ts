import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agent } from '../dsl.js'
import { initProject } from '../store/project.js'
import type { HarnessAdapter } from '../types.js'
import { createEngine } from './index.js'
import { nodeSession } from './node-session.js'

it.each(['cancel', 'fallback', 'mismatch', 'no-resume'] as const)('纠偏窗口不会串到另一个执行者：%s', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-dialogue-boundary-'))
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '会话边界' })).id
  let release!: () => void, started!: (id: string) => void
  const barrier = new Promise<void>(resolve => { release = resolve }), id = new Promise<string>(resolve => { started = resolve })
  let calls = 0
  const h: HarnessAdapter = { id: 'local', displayName: 'fixture', capabilities: { resume: mode !== 'no-resume' }, available: async () => ({ ok: true }),
    async run(req, emit) {
      const sessionId = mode === 'mismatch' && req.sessionId ? 'other' : 'original'
      emit({ type: 'started', sessionId }); calls++
      if (!req.sessionId) { started(req.env!.MESHONAL_RUN_ID!); await barrier }
      return mode === 'fallback' ? { ok: false, error: '503 overloaded', sessionId, finalText: '' } : { ok: true, sessionId, finalText: 'done' }
    } }
  const fallback = vi.fn(h.run)
  const engine = createEngine({ stores, knowledge: [], profiles: { dev: { role: 'dev', title: '', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: h.id, fallback: [{ harness: 'fallback' }] } } }, harnesses: { local: h, fallback: { ...h, id: 'fallback', run: fallback } } })
  const running = engine.start({ requirementId, workflow: { id: 'session', title: '', version: '1', stages: [], nodes: [agent({ id: 'n', role: 'dev', prompt: 'do work' })] } })
  try {
    const runId = await id, session = nodeSession(stores, runId, 'n')
    await vi.waitFor(async () => expect((await stores.events.read(runId, { types: ['harness.started'] })).length).toBe(1))
    if (mode === 'no-resume') expect(await session.view()).toBeNull()
    else {
      const turn = (await session.view())!
      await session.post(turn.token, { text: '修正', waitForReply: false }, { type: 'human', id: 'owner' })
      if (mode === 'cancel') { await engine.cancel(runId); expect(await session.view()).toBeNull() }
    }
    release()
    const result = await running
    expect(result.status).toBe(mode === 'cancel' ? 'cancelled' : mode === 'no-resume' ? 'succeeded' : 'failed')
    expect(calls).toBe(mode === 'mismatch' ? 2 : 1)
    expect(fallback).not.toHaveBeenCalled()
    expect(await session.view()).toBeNull()
  } finally { release(); await running.catch(() => {}); await rm(root, { recursive: true, force: true }) }
})

it('运行中实时插话（steer）：立刻中断当前回合并在同一 session 续跑', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-steer-'))
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '实时插话' })).id
  let started!: (id: string) => void
  const id = new Promise<string>(resolve => { started = resolve })
  const seen: Array<{ sessionId?: string; prompt: string; aborted: boolean }> = []
  const h: HarnessAdapter = {
    id: 'local', displayName: 'fixture', capabilities: { resume: true }, available: async () => ({ ok: true }),
    async run(req, emit) {
      const idx = seen.length
      const entry = { sessionId: req.sessionId, prompt: req.prompt, aborted: false }
      seen.push(entry)
      emit({ type: 'started', sessionId: 'sess-steer' })
      if (idx === 0) {
        started(req.env!.MESHONAL_RUN_ID!)
        await new Promise<void>(resolve => {
          if (req.signal?.aborted) { entry.aborted = true; resolve(); return }
          req.signal?.addEventListener('abort', () => { entry.aborted = true; resolve() }, { once: true })
        })
        return { ok: false, sessionId: 'sess-steer', finalText: '', error: 'aborted' }
      }
      emit({ type: 'message', role: 'assistant', text: '已按新指令改用 v2 完成' })
      return { ok: true, sessionId: 'sess-steer', finalText: '已按新指令改用 v2 完成' }
    },
  }
  const fallback = vi.fn(h.run)
  const engine = createEngine({
    stores, knowledge: [],
    profiles: { dev: { role: 'dev', title: '', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'local', fallback: [{ harness: 'fallback' }] } } },
    harnesses: { local: h, fallback: { ...h, id: 'fallback', run: fallback } },
  })
  const running = engine.start({ requirementId, workflow: { id: 'steer-wf', title: '', version: '1', stages: [], nodes: [agent({ id: 'n', role: 'dev', prompt: '先做 v1' })] } })
  try {
    const runId = await id, session = nodeSession(stores, runId, 'n')
    await vi.waitFor(async () => expect((await session.view())?.sessionId).toBe('sess-steer'))
    const turn = (await session.view())!
    await session.post(turn.token, { text: '立刻停手，改做 v2', waitForReply: false, mode: 'steer' }, { type: 'human', id: 'owner' })
    const result = await running
    expect(result.status).toBe('succeeded')
    expect(seen).toHaveLength(2)
    expect(seen[0]!.aborted).toBe(true)
    expect(seen[1]!.sessionId).toBe('sess-steer')
    expect(seen[1]!.prompt).toContain('立刻停手，改做 v2')
    expect(fallback).not.toHaveBeenCalled()
    const events = await stores.events.read(runId, { nodeId: 'n' })
    expect(events.some(e => e.type === 'log' && String((e.data as { message?: string }).message).includes('已按人工插话'))).toBe(true)
    expect(await stores.events.verify(runId)).toEqual({ ok: true })
  } finally { await running.catch(() => {}); await rm(root, { recursive: true, force: true }) }
})

it('远端设备池节点声明 deviceId 后开放运行中会话并固定原设备续聊', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-remote-session-'))
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '远端会话亲和' })).id
  let release!: () => void, started!: (id: string) => void
  const barrier = new Promise<void>(resolve => { release = resolve }), id = new Promise<string>(resolve => { started = resolve })
  const pinnedDevices: Array<string | undefined> = []
  const remoteAdapter: HarnessAdapter = {
    id: 'remote:claude-code', displayName: '远端 claude', capabilities: { resume: true }, available: async () => ({ ok: true }),
    async run(req, emit) {
      pinnedDevices.push(req.env?.MESHONAL_SESSION_DEVICE)
      emit({ type: 'started', sessionId: 'remote-sess-1', deviceId: 'mac-studio-1' })
      if (!req.sessionId) { started(req.env!.MESHONAL_RUN_ID!); await barrier }
      return { ok: true, sessionId: 'remote-sess-1', finalText: 'remote ok' }
    },
  }
  const engine = createEngine({
    stores, knowledge: [], harnesses: {},
    resolveRemoteHarness: () => remoteAdapter,
    profiles: { dev: { role: 'dev', title: '', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'claude-code', target: { locality: 'remote' } } } },
  })
  const running = engine.start({ requirementId, workflow: { id: 'remote-wf', title: '', version: '1', stages: [], nodes: [agent({ id: 'n', role: 'dev', prompt: 'run remote' })] } })
  try {
    const runId = await id, session = nodeSession(stores, runId, 'n')
    await vi.waitFor(async () => expect((await session.view())?.deviceId).toBe('mac-studio-1'))
    const turn = (await session.view())!
    await session.post(turn.token, { text: '在原远端机补充检查', waitForReply: false }, { type: 'human', id: 'owner' })
    release()
    const result = await running
    expect(result.status).toBe('succeeded')
    expect(pinnedDevices).toEqual([undefined, 'mac-studio-1'])
    expect(result.nodes.n?.sessionRef).toEqual({ harness: 'remote:claude-code', sessionId: 'remote-sess-1', deviceId: 'mac-studio-1' })
  } finally { release(); await running.catch(() => {}); await rm(root, { recursive: true, force: true }) }
})
