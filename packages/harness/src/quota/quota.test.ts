import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectClaudeQuota,
  collectLocalFastQuotas,
  collectSubscriptionQuotas,
  parseAgyUsageOutput,
  parseClaudeStatuslineQuota,
  readCodexRolloutQuota,
  reconcileQuotaAgent,
} from './index.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('subscription quota collectors', () => {
  it('从 Codex rollout-*.jsonl 0ms 零消耗读取滚动配额窗口', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-quota-codex-'))
    dirs.push(dir)
    const sessDir = join(dir, 'sessions', '2026', '11')
    await mkdir(sessDir, { recursive: true })
    const resetUnix = Math.floor(Date.now() / 1000) + 3600
    await writeFile(join(sessDir, 'rollout-20261128.jsonl'), [
      JSON.stringify({ timestamp: '2026-11-28T10:00:00Z', payload: { type: 'other' } }),
      JSON.stringify({
        timestamp: '2026-11-28T10:05:00Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            plan_type: 'pro',
            primary: { used_percent: 32, window_minutes: 300, resets_at: resetUnix },
            secondary: { used_percent: 15, window_minutes: 10080, resets_at: resetUnix + 86400 },
          },
        },
      }),
    ].join('\n'), 'utf8')

    const quota = await readCodexRolloutQuota(dir)
    expect(quota?.status).toBe('ok')
    expect(quota?.source).toBe('rollout')
    expect(quota?.plan).toBe('pro')
    expect(quota?.pools?.[0]?.windows).toEqual([
      { id: '5h', label: '5 小时窗口', remainingPct: 68, resetsAt: new Date(resetUnix * 1000).toISOString() },
      { id: 'weekly', label: '7 天窗口', remainingPct: 85, resetsAt: new Date((resetUnix + 86400) * 1000).toISOString() },
    ])
  })

  it('解析 Claude statusline 缓存且在自定义 API 模式下标注 degraded 并剥离 PII', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-quota-claude-'))
    dirs.push(dir)
    const now = new Date('2026-11-28T12:00:00Z')
    const parsed = parseClaudeStatuslineQuota(JSON.stringify({
      plan: 'Max 20x',
      email: 'secret@example.com',
      rate_limits: { five_hour: { used_percentage: 91, resets_at: 1800000000 } },
    }), now)
    expect(parsed?.status).toBe('ok')
    expect(parsed?.pools?.[0]?.windows[0]?.remainingPct).toBe(9)
    expect(JSON.stringify(parsed)).not.toContain('secret@example.com')

    await writeFile(join(dir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://proxy.internal' } }), 'utf8')
    const customApi = await collectClaudeQuota({ claudeConfigDir: dir, allowCliProbe: false, env: {}, now: () => now })
    expect(customApi?.status).toBe('degraded')
    expect(customApi?.plan).toContain('API')
  })

  it('解析 Antigravity usage 输出，并在刷新报错时保留上次已知有效配额', async () => {
    const agy = parseAgyUsageOutput(JSON.stringify({
      plan: 'Pro',
      models: [
        { name: 'gemini-3-pro', group: 'Gemini', remainingPct: 82, resetsAt: '2026-11-29T00:00:00Z' },
        { name: 'claude-sonnet', group: 'Claude/GPT', remainingFraction: 0.4, resetsAt: '2026-11-29T00:00:00Z' },
      ],
    }), '', 0, '2026-11-28T12:00:00Z')
    expect(agy.status).toBe('ok')
    expect(agy.pools).toHaveLength(2)

    const reconciled = reconcileQuotaAgent(agy, { harness: 'antigravity', name: 'Antigravity', status: 'error', note: '超时' })
    expect(reconciled.status).toBe('ok')
    expect(reconciled.stale).toBe(true)
    expect(reconciled.pools).toHaveLength(2)

    const fast = await collectLocalFastQuotas({ home: join(tmpdir(), 'nonexistent-meshonal-home'), env: {} })
    expect(Array.isArray(fast)).toBe(true)

    const withCursor = await collectSubscriptionQuotas({ targets: ['cursor-agent'], allowCliProbe: false })
    expect(withCursor[0]?.status).toBe('external')
  })
})
