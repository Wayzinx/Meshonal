import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkHarnessQuota, readCachedQuotaSnapshot, writeCachedQuotaSnapshot } from './quota-guard.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('quota-guard', () => {
  it('命中未过期低配额窗口时返回 low: true，窗口过期后自动失效', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-quota-guard-'))
    dirs.push(dir)
    const now = Date.parse('2026-11-28T12:00:00Z')
    await writeCachedQuotaSnapshot(dir, {
      updatedAt: '2026-11-28T11:59:00Z',
      stale: false,
      refreshing: false,
      refreshCooldownSec: 0,
      agents: [
        {
          harness: 'codex',
          name: 'Codex',
          status: 'ok',
          pools: [{
            windows: [
              { id: '5h', label: '5 小时窗口', remainingPct: 4, resetsAt: '2026-11-28T14:00:00Z' },
              { id: 'weekly', label: '7 天窗口', remainingPct: 60, resetsAt: '2026-12-03T00:00:00Z' },
            ],
          }],
        },
        {
          harness: 'claude-code',
          name: 'Claude Code',
          status: 'ok',
          pools: [{
            windows: [{ id: '5h', label: '5 小时窗口', remainingPct: 2, resetsAt: '2026-11-28T11:00:00Z' }],
          }],
        },
      ],
    })

    expect((await readCachedQuotaSnapshot(dir))?.agents).toHaveLength(2)
    expect(await checkHarnessQuota(dir, 'codex', 5, now)).toEqual({ low: true, windowId: '5h', remainingPct: 4 })
    expect(await checkHarnessQuota(dir, 'codex', 3, now)).toEqual({ low: false, windowId: '5h', remainingPct: 4 })
    // claude-code 的低配额窗口已于 11:00 重置，12:00 不应再拦截
    expect(await checkHarnessQuota(dir, 'claude-code', 5, now)).toEqual({ low: false })
  })
})
