import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { circuitPolicyForKind } from './harness-failure.js'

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

function healthFilePath(taktDir: string): string {
  return join(resolve(taktDir), 'cache', 'harness-health.json')
}

async function ensureSpace(taktDir: string): Promise<Map<string, HarnessHealthEntry>> {
  const root = resolve(taktDir)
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

async function persistSpace(taktDir: string, map: Map<string, HarnessHealthEntry>): Promise<void> {
  const root = resolve(taktDir)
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
  taktDir: string,
  target: HarnessCircuitTarget,
  now = Date.now(),
): Promise<{ open: boolean; remainingMs: number; entry?: HarnessHealthEntry }> {
  const map = await ensureSpace(taktDir)
  const entry = map.get(targetKey(target))
  if (!entry || entry.state !== 'open' || !entry.openUntil) return { open: false, remainingMs: 0, entry }
  const until = Date.parse(entry.openUntil)
  if (!Number.isFinite(until) || until <= now) {
    // 冷却结束：允许半开探测一次
    return { open: false, remainingMs: 0, entry }
  }
  return { open: true, remainingMs: until - now, entry }
}

export async function recordHarnessFailure(
  taktDir: string,
  target: HarnessCircuitTarget,
  kind: string,
  error: string,
  now = Date.now(),
): Promise<HarnessHealthEntry> {
  const map = await ensureSpace(taktDir)
  const key = targetKey(target)
  const prev = map.get(key)
  const policy = circuitPolicyForKind(kind)
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
  const shouldOpen = consecutiveFailures >= policy.threshold
  const tripCount = shouldOpen ? (prev?.tripCount ?? 0) + 1 : (prev?.tripCount ?? 0)
  const cooldownMs = shouldOpen ? Math.min(MAX_COOLDOWN_MS, policy.cooldownMs * Math.pow(2, Math.max(0, tripCount - 1))) : 0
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
  }
  map.set(key, entry)
  await persistSpace(taktDir, map)
  return entry
}

export async function recordHarnessSuccess(
  taktDir: string,
  target: HarnessCircuitTarget,
  durationMs: number,
  now = Date.now(),
): Promise<HarnessHealthEntry> {
  const map = await ensureSpace(taktDir)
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
  await persistSpace(taktDir, map)
  return entry
}

export async function listHarnessHealth(taktDir: string, now = Date.now()): Promise<HarnessHealthEntry[]> {
  const map = await ensureSpace(taktDir)
  return [...map.values()].map((entry) => {
    const expired = entry.state === 'open' && (!entry.openUntil || Date.parse(entry.openUntil) <= now)
    return expired ? { ...entry, state: 'closed' as const, openUntil: undefined } : entry
  })
}

export async function resetHarnessCircuit(taktDir: string, harness?: string): Promise<void> {
  const map = await ensureSpace(taktDir)
  if (!harness) {
    map.clear()
  } else {
    for (const [key, entry] of map.entries()) {
      if (entry.harness === harness) map.delete(key)
    }
  }
  await persistSpace(taktDir, map)
}
