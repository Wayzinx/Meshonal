import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { AgentQuota, QuotaSnapshot } from '../api.js'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'

const QUOTA_FILE = 'quota-snapshot.json'

function quotaFilePath(meshonalDir: string): string {
  return join(resolve(meshonalDir), 'cache', QUOTA_FILE)
}

export async function readCachedQuotaSnapshot(meshonalDir: string): Promise<QuotaSnapshot | undefined> {
  try {
    const data = await readJsonFile<QuotaSnapshot>(quotaFilePath(meshonalDir))
    if (data && Array.isArray(data.agents)) return data
  } catch {
    // 缓存缺失或损坏时静默降级，绝不阻断主运行
  }
  return undefined
}

export async function writeCachedQuotaSnapshot(meshonalDir: string, snapshot: QuotaSnapshot): Promise<void> {
  const root = resolve(meshonalDir)
  try {
    await mkdir(join(root, 'cache'), { recursive: true })
    await writeFileAtomic(quotaFilePath(root), JSON.stringify(snapshot, null, 2))
  } catch {
    // 持久化配额缓存失败不应影响主流程
  }
}

export interface QuotaGuardCheck {
  low: boolean
  windowId?: string
  remainingPct?: number
}

function lowestWindow(agent: AgentQuota, now: number): { id: string; remainingPct: number } | undefined {
  if (agent.status !== 'ok' || !agent.pools?.length) return undefined
  let lowest: { id: string; remainingPct: number } | undefined
  for (const pool of agent.pools) {
    for (const win of pool.windows) {
      if (win.resetsAt) {
        const resetMs = Date.parse(win.resetsAt)
        if (Number.isFinite(resetMs) && resetMs <= now) continue
      }
      if (!lowest || win.remainingPct < lowest.remainingPct) lowest = { id: win.id, remainingPct: win.remainingPct }
    }
  }
  return lowest
}

async function cachedAgentQuota(meshonalDir: string, harnessId: string): Promise<AgentQuota | undefined> {
  const snapshot = await readCachedQuotaSnapshot(meshonalDir)
  const normalized = harnessId === 'claude' ? 'claude-code' : harnessId === 'agy' ? 'antigravity' : harnessId
  return snapshot?.agents.find(item => item.harness === normalized)
}

/** 剩余不超过这个百分比就当窗口已用尽：快照是取整的，0.4% 和 0% 一样打不通。 */
const EXHAUSTED_PCT = 0.5

/** 几个窗口同时用尽要等最晚的那个；没有用尽的窗口（可能只是并发限流）返回 undefined。 */
function exhaustedUntil(agent: AgentQuota, now: number): number | undefined {
  if (agent.status !== 'ok') return undefined
  let latest: number | undefined
  for (const win of agent.pools?.flatMap(pool => pool.windows) ?? []) {
    const resetMs = win.resetsAt ? Date.parse(win.resetsAt) : NaN
    if (win.remainingPct > EXHAUSTED_PCT || !Number.isFinite(resetMs) || resetMs <= now) continue
    latest = Math.max(latest ?? 0, resetMs)
  }
  return latest
}

/** 一份额度快照此刻还剩多少；有窗口用尽时带上恢复时间。 */
export function quotaLeft(agent: AgentQuota | undefined, now = Date.now()): { remainingPct?: number; exhausted: boolean; resetAt?: number } {
  const remainingPct = agent && lowestWindow(agent, now)?.remainingPct
  return { remainingPct, exhausted: remainingPct !== undefined && remainingPct <= EXHAUSTED_PCT, resetAt: agent && exhaustedUntil(agent, now) }
}

/** 自带订阅撞上额度时，从配额快照里找已用尽窗口的恢复时间。 */
export async function quotaResetAt(meshonalDir: string, harnessId: string, now = Date.now()): Promise<number | undefined> {
  const agent = await cachedAgentQuota(meshonalDir, harnessId)
  return agent && exhaustedUntil(agent, now)
}

/**
 * 核对某个自带订阅 harness 是否触发低配额跳过阈值。
 * 仅对未过期的有效滚动窗口生效；快照缺失、过期或无数据时返回 low: false，绝不误伤可用节点。
 */
export async function checkHarnessQuota(
  meshonalDir: string,
  harnessId: string,
  thresholdPct: number,
  now = Date.now(),
): Promise<QuotaGuardCheck> {
  if (!Number.isFinite(thresholdPct) || thresholdPct < 0) return { low: false }
  const agent = await cachedAgentQuota(meshonalDir, harnessId)
  if (!agent) return { low: false }
  const win = lowestWindow(agent, now)
  if (!win) return { low: false }
  return win.remainingPct <= thresholdPct
    ? { low: true, windowId: win.id, remainingPct: win.remainingPct }
    : { low: false, windowId: win.id, remainingPct: win.remainingPct }
}
