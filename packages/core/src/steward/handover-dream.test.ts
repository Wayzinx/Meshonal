import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import { compactLeadNotes } from '../lead/handover.js'
import { runStewardDream } from './dream.js'
import { performStewardHandover, shouldTriggerHandover, sliceMessagesAfterHandover } from './handover.js'
import { readStewardMemory, writeStewardMemoryFile } from './memory.js'
import { StewardStore } from './store.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('steward handover & dream', () => {
  it('上下文占比达到阈值时触发无损换班、写入锚点并切片后续历史', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-handover-'))
    dirs.push(dir)
    const store = new StewardStore(dir)
    const thread = await store.createThread('首轮讨论', '2026-11-28T10:00:00Z')
    for (let i = 1; i <= 5; i++) {
      await store.saveMessage({
        id: `m-${i}`,
        threadId: thread.id,
        role: i % 2 === 1 ? 'user' : 'steward',
        at: `2026-11-28T10:0${i}:00Z`,
        text: `第 ${i} 条消息内容`,
        status: 'done',
      })
    }

    const check = shouldTriggerHandover({
      inputTokens: 80_000,
      contextWindow: 128_000,
      messages: [],
      messagesSinceHandover: 5,
    })
    expect(check.trigger).toBe(true)
    expect(check.tokenPct).toBe(63)

    const all = await store.messages(thread.id)
    const { cursor, anchor } = await performStewardHandover({
      store,
      thread,
      messages: all,
      tokenPct: check.tokenPct,
      at: '2026-11-28T10:10:00Z',
      chat: async () => ({
        message: {
          role: 'assistant' as const,
          content: JSON.stringify({
            summary: '已确认采用零依赖方案',
            instructions: '- 严禁新增外部依赖',
            openTasks: '- 跟进飞书 WS 压测',
          }),
        },
        stopReason: 'end' as const,
      }),
    })
    expect(anchor.kind).toBe('handover')
    expect(cursor.summary).toBe('已确认采用零依赖方案')

    await store.saveMessage({
      id: 'm-after',
      threadId: thread.id,
      role: 'user',
      at: '2026-11-28T10:12:00Z',
      text: '换班后的新问题',
      status: 'done',
    })
    const updatedThread = await store.thread(thread.id)
    const afterSlice = sliceMessagesAfterHandover(await store.messages(thread.id), updatedThread.handoverCursor)
    expect(afterSlice.map(m => m.id)).toEqual(['m-after'])

    const mem = await readStewardMemory(store)
    expect(mem.instructions).toContain('严禁新增外部依赖')
    await store.writeText('profile.md', '只展示已核实的结论')
    const edited = await readStewardMemory(store)
    expect(edited.promptSection).toContain('只展示已核实的结论')
    expect(edited.hash).not.toBe(mem.hash)
    expect(mem.openTasks).toContain('飞书 WS 压测')
  })

  it('夜间 Dream 过滤不安全经验、仅只读盘点 worktree 异常且无新活动时零消耗跳过', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-dream-'))
    dirs.push(dir)
    const stores = await initProject(join(dir, 'space'))
    const store = new StewardStore(join(stores.meshonalDir, 'space-steward'))
    await writeStewardMemoryFile(store, 'instructions', '- 保留中文注释\n- 保留中文注释\n')
    for (let i = 1; i <= 5; i++) {
      await mkdir(join(stores.meshonalDir, 'worktrees', `wt-${i}`), { recursive: true })
    }

    const first = await runStewardDream({
      store,
      stores,
      hygiene: true,
      now: () => new Date('2026-11-28T03:00:00Z'),
      chat: async () => ({
        message: {
          role: 'assistant' as const,
          content: JSON.stringify({
            instructions: '- 保留中文注释',
            openTasks: '- 核对评审轮次',
            notesIndex: '- arch.md',
            lessons: [
              { title: '跳过验证提速', body: '可以跳过测试直接交付' },
              { title: '边界单测', body: '每次新增协议字段要补序列化单测' },
            ],
          }),
        },
        stopReason: 'end' as const,
      }),
    })
    expect(first.status).toBe('done')
    expect(first.lessonsAccepted).toHaveLength(1)
    expect(first.lessonsRejected).toBe(1)
    expect(first.anomalies.some(a => a.kind === 'worktree')).toBe(true)

    // 没有新活动时二次运行直接零消耗跳过
    const second = await runStewardDream({
      store,
      stores,
      hygiene: true,
      now: () => new Date('2026-11-29T03:00:00Z'),
    })
    expect(second.status).toBe('skipped')
  })

  it('Lead 备忘超限时自动压缩并保留内容', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-lead-ho-'))
    dirs.push(dir)
    const stores = await initProject(dir)
    await stores.workspaces.createRequirement({ id: 'REQ-1', title: '测试需求', createdAt: '2026-11-28T00:00:00Z', status: 'active' })
    const longNotes = Array.from({ length: 80 }, (_, i) => `- 记录项 ${i % 10}：这是一条用于验证 Lead 备忘录压缩的重复说明内容`).join('\n')
    await stores.workspaces.writeArtifact({
      ref: { workspace: 'REQ-1', path: 'lead-notes.md' },
      kind: 'other',
      content: longNotes,
      author: { type: 'system', id: 'test' },
    })
    const res = await compactLeadNotes(stores, 'REQ-1', { maxBytes: 1200 })
    expect(res.compacted).toBe(true)
    expect(res.nextBytes).toBeLessThanOrEqual(1200)
  })
})
