import type { AgentQuota, QuotaPool, QuotaWindow } from '@meshonal/core'

export interface QuotaCollectorOptions {
  home?: string
  codexHome?: string
  claudeConfigDir?: string
  cacheDir?: string
  now?: () => Date
  /** 是否允许短超时拉起本地 CLI 探测（默认 true；0ms 快路径传 false）。 */
  allowCliProbe?: boolean
  env?: NodeJS.ProcessEnv
  /** 仅测试注入：覆盖命令执行。 */
  execCli?: (bin: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string; exitCode: number }>
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function normalizeHarnessQuotaId(kind: string): string {
  const lower = kind.trim().toLowerCase()
  if (lower === 'agy' || lower === 'antigravity') return 'antigravity'
  if (lower === 'claude' || lower === 'claude-code') return 'claude-code'
  if (lower === 'cursor' || lower === 'cursor-agent') return 'cursor-agent'
  return lower
}

export function formatWindowDuration(minutes: number, fallbackId: string, fallbackLabel: string): { id: string; label: string } {
  if (!Number.isFinite(minutes) || minutes <= 0) return { id: fallbackId, label: fallbackLabel }
  if (minutes >= 240 && minutes <= 360) return { id: '5h', label: '5 小时窗口' }
  if (minutes >= 9000 && minutes <= 11520) return { id: 'weekly', label: '7 天窗口' }
  if (minutes >= 40000 && minutes <= 46080) return { id: '30d', label: '30 天窗口' }
  if (minutes < 60) return { id: `${Math.round(minutes)}m`, label: `${Math.round(minutes)} 分钟窗口` }
  if (minutes < 1440) {
    const h = Math.round(minutes / 60)
    return { id: `${h}h`, label: `${h} 小时窗口` }
  }
  const d = Math.round(minutes / 1440)
  return { id: `${d}d`, label: `${d} 天窗口` }
}

/** 故障保底：CLI 探测超时或失败时保留上次已知的有效窗口数值并标记 stale，绝不把已知额度清零。 */
export function reconcileQuotaAgent(prev: AgentQuota | undefined, cur: AgentQuota): AgentQuota {
  if (!prev || cur.status === 'ok' || !prev.pools?.length) return cur
  if (cur.status === 'error' || cur.status === 'optin') {
    return {
      ...prev,
      stale: true,
      note: cur.note ?? prev.note ?? '本次刷新超时，暂显示上次已知配额',
    }
  }
  return cur
}

export function lowestActiveQuotaWindow(agent: AgentQuota, nowMs = Date.now()): QuotaWindow | undefined {
  if (agent.status !== 'ok' || !agent.pools?.length) return undefined
  let lowest: QuotaWindow | undefined
  for (const pool of agent.pools) {
    for (const win of pool.windows) {
      if (win.resetsAt) {
        const resetMs = Date.parse(win.resetsAt)
        if (Number.isFinite(resetMs) && resetMs <= nowMs) continue
      }
      if (!lowest || win.remainingPct < lowest.remainingPct) lowest = win
    }
  }
  return lowest
}

export type { AgentQuota, QuotaPool, QuotaWindow }
