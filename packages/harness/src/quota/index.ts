import type { AgentQuota } from '@meshonal/core'
import { collectAgyQuota } from './agy.js'
import { collectClaudeQuota } from './claude.js'
import { collectCodexQuota } from './codex.js'
import { normalizeHarnessQuotaId, reconcileQuotaAgent, type QuotaCollectorOptions } from './types.js'

export { parseCodexRateLimits, readCodexRolloutQuota, collectCodexQuota, type RawCodexRateLimits, type RawCodexWindow } from './codex.js'
export { parseClaudeStatuslineQuota, collectClaudeQuota } from './claude.js'
export { parseAgyUsageOutput, collectAgyQuota } from './agy.js'
export { clampPct, formatWindowDuration, lowestActiveQuotaWindow, normalizeHarnessQuotaId, reconcileQuotaAgent, type QuotaCollectorOptions } from './types.js'

const ORDER = ['antigravity', 'codex', 'claude-code', 'cursor-agent']

export async function collectSubscriptionQuotas(
  options: QuotaCollectorOptions & { previous?: AgentQuota[]; targets?: string[] } = {},
): Promise<AgentQuota[]> {
  const prevMap = new Map((options.previous ?? []).map(item => [normalizeHarnessQuotaId(item.harness), item]))
  const targets = options.targets?.length
    ? [...new Set(options.targets.map(normalizeHarnessQuotaId))]
    : ['antigravity', 'codex', 'claude-code']

  const collected = await Promise.all(targets.map(async kind => {
    if (kind === 'codex') return collectCodexQuota(options)
    if (kind === 'claude-code') return collectClaudeQuota(options)
    if (kind === 'antigravity') return collectAgyQuota(options)
    if (kind === 'cursor-agent') {
      return {
        harness: 'cursor-agent',
        name: 'Cursor',
        status: 'external' as const,
        updatedAt: (options.now ?? (() => new Date()))().toISOString(),
        note: '请在 Cursor 官网账单页查看订阅额度',
        linkUrl: 'https://cursor.com/settings',
      }
    }
    return undefined
  }))

  const results: AgentQuota[] = []
  for (const item of collected) {
    if (!item) continue
    const key = normalizeHarnessQuotaId(item.harness)
    results.push(reconcileQuotaAgent(prevMap.get(key), item))
  }
  return results.sort((a, b) => {
    const rankA = ORDER.indexOf(a.harness)
    const rankB = ORDER.indexOf(b.harness)
    return (rankA === -1 ? 99 : rankA) - (rankB === -1 ? 99 : rankB) || a.harness.localeCompare(b.harness)
  })
}

/** 0ms 纯本地文件采集，绝不拉起任何子进程或网络请求；适用于任务结束防抖刷新与远端 Link 附带上报。 */
export function collectLocalFastQuotas(options: Omit<QuotaCollectorOptions, 'allowCliProbe'> & { previous?: AgentQuota[] } = {}): Promise<AgentQuota[]> {
  return collectSubscriptionQuotas({ ...options, allowCliProbe: false, targets: ['codex', 'claude-code'] })
}
