import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import { listNodeFollowups, nodeFollowupStore } from './node-followup.js'

it('nodeFollowupStore 独立落盘、自动脱敏且支持按 run 汇总', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-followup-store-'))
  try {
    const stores = await initProject(root)
    const store = nodeFollowupStore(stores, 'run-1', 'stage/build')
    expect(await store.read()).toBeUndefined()
    expect(store.redact('token sk-testsecret999')).toBe('token [REDACTED]')
    await store.mutate((current) => ({
      next: {
        ...current,
        updatedAt: '2026-12-05T12:00:00.000Z',
        sessionRef: { harness: 'codex', sessionId: 'sess-1' },
        turns: [{
          id: 'ft-1', status: 'done', userText: '解释改动', actor: { type: 'human', id: 'dev' },
          mode: 'readonly', createdAt: '2026-12-05T12:00:00.000Z', endedAt: '2026-12-05T12:00:02.000Z',
          resumed: true, harness: 'codex', sessionId: 'sess-1', reply: '只改了导出函数', tools: [],
        }],
      },
      result: undefined,
    }))
    const loaded = await store.read()
    expect(loaded?.turns).toHaveLength(1)
    expect(loaded?.sessionRef?.sessionId).toBe('sess-1')
    const all = await listNodeFollowups(stores, 'run-1')
    expect(all.get('stage/build')?.turns[0]?.reply).toBe('只改了导出函数')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
