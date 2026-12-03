import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { circuitPolicyForKind, isTransientEnvFailure } from './harness-failure.js'
import { MAX_RESET_WAIT_MS, resetGraceMs, type RetryAtHint } from './retry-at.js'

export interface HarnessCircuitTarget {
  harness: string
  provider?: string
  model?: string
}

export interface HarnessHealthEntry {
  key: string
  harness: string
  provider?: string
  model?: string
  state: 'closed' | 'open'
  consecutiveFailures: number
  totalFailures: number
  totalSuccesses: number
  tripCount: number
  totalDurationMs: number
  lastKind?: string
  lastError?: string
  lastFailureAt?: string
  lastSuccessAt?: string
  openUntil?: string
  /** 厂商给的恢复时间：熔断到这个时刻（加宽限），期间排在链尾也不调用。 */
  resetAt?: string
  resetSource?: RetryAtHint['source']
}

interface HealthFile {
  version: 1
  updatedAt: string
  entries: Record<string, HarnessHealthEntry>
}

const MAX_COOLDOWN_MS = 60 * 60_000
const spaces = new Map<string, Map<string, HarnessHealthEntry>>()
const loaded = new Set<string>()

function targetKey(target: HarnessCircuitTarget): string {
  return `${target.harness}|${target.provider ?? ''}|${target.model ?? ''}`
}

function healthFilePath(meshonalDir: string): string {
  return join(resolve(meshonalDir), 'cache', 'harness-health.json')
}

async function ensureSpace(meshonalDir: string): Promise<Map<string, HarnessHealthEntry>> {
  const root = resolve(meshonalDir)
  let map = spaces.get(root)
  if (!map) {
    map = new Map()
    spaces.set(root, map)
  }
  if (!loaded.has(root)) {
    loaded.add(root)
    try {
      const data = await readJsonFile<HealthFile>(healthFilePath(root))
      if (data?.entries && typeof data.entries === 'object') {
        for (const [key, entry] of Object.entries(data.entries)) {
          if (!map.has(key) && entry && typeof entry.harness === 'string') map.set(key, entry)
        }
      }
    } catch {
      // 缓存损坏或不可读时静默忽略，不影响主运行
    }
  }
  return map
}

async function persistSpace(meshonalDir: string, map: Map<string, HarnessHealthEntry>): Promise<void> {
  const root = resolve(meshonalDir)
  const file = healthFilePath(root)
  try {
    await mkdir(join(root, 'cache'), { recursive: true })
    const payload: HealthFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: Object.fromEntries(map.entries()),
    }
    await writeFileAtomic(file, JSON.stringify(payload, null, 2))
  } catch {
    // 持久化健康缓存失败不应阻断执行
  }
}

export async function checkHarnessCircuit(
  meshonalDir: string,
  target: HarnessCircuitTarget,
  now = Date.now(),
): Promise<{ open: boolean; remainingMs: number; entry?: HarnessHealthEntry; resetAt?: number }> {
  const map = await ensureSpace(meshonalDir)
  const entry = map.get(targetKey(target))
  if (!entry || entry.state !== 'open' || !entry.openUntil) return { open: false, remainingMs: 0, entry }
  const until = Date.parse(entry.openUntil)
  if (!Number.isFinite(until) || until <= now) {
    // 冷却结束：允许半开探测一次
    return { open: false, remainingMs: 0, entry }
  }
  return { open: true, remainingMs: until - now, entry, ...(entry.resetAt ? { resetAt: until } : {}) }
}

export async function recordHarnessFailure(
  meshonalDir: string,
  target: HarnessCircuitTarget,
  kind: string,
  error: string,
  now = Date.now(),
  reset?: RetryAtHint,
): Promise<HarnessHealthEntry> {
  const map = await ensureSpace(meshonalDir)
  const key = targetKey(target)
  const prev = map.get(key)
  const policy = circuitPolicyForKind(kind)
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
  // 厂商明说了几点恢复：首错就熔断到那个时刻，不再按次数试探，也不受 60 分钟上限约束。
  const vendor = reset && isTransientEnvFailure(kind) && reset.at > now ? reset : undefined
  const shouldOpen = vendor !== undefined || consecutiveFailures >= policy.threshold
  const tripCount = shouldOpen ? (prev?.tripCount ?? 0) + 1 : (prev?.tripCount ?? 0)
  const cooldownMs = vendor ? Math.min(MAX_RESET_WAIT_MS, vendor.at - now + resetGraceMs(vendor.at - now))
    : shouldOpen ? Math.min(MAX_COOLDOWN_MS, policy.cooldownMs * Math.pow(2, Math.max(0, tripCount - 1))) : 0
  const entry: HarnessHealthEntry = {
    key,
    harness: target.harness,
    ...(target.provider ? { provider: target.provider } : {}),
    ...(target.model ? { model: target.model } : {}),
    state: shouldOpen ? 'open' : 'closed',
    consecutiveFailures,
    totalFailures: (prev?.totalFailures ?? 0) + 1,
    totalSuccesses: prev?.totalSuccesses ?? 0,
    tripCount,
    totalDurationMs: prev?.totalDurationMs ?? 0,
    lastKind: kind,
    lastError: error.slice(0, 400),
    lastFailureAt: new Date(now).toISOString(),
    ...(prev?.lastSuccessAt ? { lastSuccessAt: prev.lastSuccessAt } : {}),
    ...(shouldOpen ? { openUntil: new Date(now + cooldownMs).toISOString() } : {}),
    ...(vendor ? { resetAt: new Date(vendor.at).toISOString(), resetSource: vendor.source } : {}),
  }
  map.set(key, entry)
  await persistSpace(meshonalDir, map)
  return entry
}

export async function recordHarnessSuccess(
  meshonalDir: string,
  target: HarnessCircuitTarget,
  durationMs: number,
  now = Date.now(),
): Promise<HarnessHealthEntry> {
  const map = await ensureSpace(meshonalDir)
  const key = targetKey(target)
  const prev = map.get(key)
  const entry: HarnessHealthEntry = {
    key,
    harness: target.harness,
    ...(target.provider ? { provider: target.provider } : {}),
    ...(target.model ? { model: target.model } : {}),
    state: 'closed',
    consecutiveFailures: 0,
    totalFailures: prev?.totalFailures ?? 0,
    totalSuccesses: (prev?.totalSuccesses ?? 0) + 1,
    tripCount: 0,
    totalDurationMs: (prev?.totalDurationMs ?? 0) + Math.max(0, durationMs),
    ...(prev?.lastKind ? { lastKind: prev.lastKind } : {}),
    ...(prev?.lastError ? { lastError: prev.lastError } : {}),
    ...(prev?.lastFailureAt ? { lastFailureAt: prev.lastFailureAt } : {}),
    lastSuccessAt: new Date(now).toISOString(),
  }
  map.set(key, entry)
  await persistSpace(meshonalDir, map)
  return entry
}

export async function listHarnessHealth(meshonalDir: string, now = Date.now()): Promise<HarnessHealthEntry[]> {
  const map = await ensureSpace(meshonalDir)
  return [...map.values()].map((entry) => {
    const expired = entry.state === 'open' && (!entry.openUntil || Date.parse(entry.openUntil) <= now)
    return expired ? { ...entry, state: 'closed' as const, openUntil: undefined, resetAt: undefined, resetSource: undefined } : entry
  })
}

export async function resetHarnessCircuit(meshonalDir: string, harness?: string): Promise<void> {
  const map = await ensureSpace(meshonalDir)
  if (!harness) {
    map.clear()
  } else {
    for (const [key, entry] of map.entries()) {
      if (entry.harness === harness) map.delete(key)
    }
  }
  await persistSpace(meshonalDir, map)
}
