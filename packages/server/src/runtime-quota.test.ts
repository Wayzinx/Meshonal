import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initProject, readCachedQuotaSnapshot } from '@meshonal/core'
import { RuntimeQuotaService } from './runtime-quota.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('RuntimeQuotaService', () => {
  it('合并并发 singleflight 刷新、遵守 30s 冷却并在报错时保留已知配额', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-srv-quota-'))
    dirs.push(dir)
    const stores = await initProject(dir)
    let nowMs = Date.parse('2026-11-28T12:00:00Z')
    let calls = 0

    const service = new RuntimeQuotaService({
      now: () => new Date(nowMs),
      collector: async () => {
        calls++
        if (calls === 1) {
          return [{
            harness: 'codex',
            name: 'Codex',
            status: 'ok',
            pools: [{ windows: [{ id: '5h', label: '5 小时窗口', remainingPct: 72 }] }],
          }]
        }
        return [{ harness: 'codex', name: 'Codex', status: 'error', note: '探测超时' }]
      },
    })

    const [a, b] = await Promise.all([service.get(stores, true), service.get(stores, true)])
    expect(calls).toBe(1)
    expect(a.agents[0]?.pools?.[0]?.windows[0]?.remainingPct).toBe(72)
    expect(b.agents[0]?.pools?.[0]?.windows[0]?.remainingPct).toBe(72)
    expect((await readCachedQuotaSnapshot(stores.meshonalDir))?.agents[0]?.harness).toBe('codex')

    // 手动刷新首次执行（报错但保留旧数值并标 stale）
    nowMs += 40_000
    const failed = await service.refresh(stores)
    expect(calls).toBe(2)
    expect(failed.agents[0]?.status).toBe('ok')
    expect(failed.agents[0]?.stale).toBe(true)
    expect(failed.agents[0]?.pools?.[0]?.windows[0]?.remainingPct).toBe(72)

    // 30 秒冷却期内再次手动刷新不触发新探测
    nowMs += 5_000
    const cooled = await service.refresh(stores)
    expect(calls).toBe(2)
    expect(cooled.refreshCooldownSec).toBeGreaterThan(0)
  })
})
