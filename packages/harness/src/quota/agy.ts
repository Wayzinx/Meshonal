import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { clampPct, type AgentQuota, type QuotaCollectorOptions, type QuotaPool, type QuotaWindow } from './types.js'

const execFileAsync = promisify(execFile)
const AGY_TIMEOUT_MS = 10_000

interface RawAgyModelQuota {
  id?: string
  name?: string
  group?: string
  remainingPct?: number
  remaining_pct?: number
  remainingFraction?: number
  usedPct?: number
  used_pct?: number
  resetsAt?: string
  resets_at?: string
}

export function parseAgyUsageOutput(stdout: string, stderr: string, exitCode: number, updatedAt: string): AgentQuota {
  const base: AgentQuota = { harness: 'antigravity', name: 'Antigravity', status: 'error', source: 'cli', updatedAt }
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { ...base, note: exitCode !== 0 ? (stderr.trim().slice(0, 160) || '读取 Antigravity 额度失败') : '未返回额度数据' }
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      plan?: string
      pools?: Array<{ group?: string; models?: string[]; windows?: Array<{ id?: string; label?: string; remainingPct?: number; remaining_pct?: number; resetsAt?: string; resets_at?: string }> }>
      models?: RawAgyModelQuota[]
      result?: string
    }
    if (Array.isArray(parsed.pools) && parsed.pools.length) {
      const pools: QuotaPool[] = parsed.pools
        .map(pool => {
          const windows: QuotaWindow[] = (pool.windows ?? [])
            .map((win, idx) => {
              const pct = typeof win.remainingPct === 'number' ? win.remainingPct : typeof win.remaining_pct === 'number' ? win.remaining_pct : undefined
              if (pct === undefined || !Number.isFinite(pct)) return undefined
              const resetsAt = win.resetsAt ?? win.resets_at
              return {
                id: win.id || `w${idx + 1}`,
                label: win.label || win.id || '配额窗口',
                remainingPct: clampPct(pct),
                ...(resetsAt ? { resetsAt } : {}),
              }
            })
            .filter((item): item is QuotaWindow => item !== undefined)
          return windows.length ? { ...(pool.group ? { group: pool.group } : {}), ...(pool.models?.length ? { models: pool.models } : {}), windows } : undefined
        })
        .filter((item): item is QuotaPool => item !== undefined)
      if (pools.length) {
        return { ...base, status: 'ok', ...(parsed.plan ? { plan: parsed.plan } : {}), pools }
      }
    }
    if (Array.isArray(parsed.models) && parsed.models.length) {
      const grouped = new Map<string, { models: string[]; lowest: number; resetsAt?: string }>()
      for (const model of parsed.models) {
        const pct = typeof model.remainingPct === 'number' ? model.remainingPct
          : typeof model.remaining_pct === 'number' ? model.remaining_pct
            : typeof model.remainingFraction === 'number' ? model.remainingFraction * 100
              : typeof model.usedPct === 'number' ? 100 - model.usedPct
                : typeof model.used_pct === 'number' ? 100 - model.used_pct
                  : undefined
        if (pct === undefined || !Number.isFinite(pct)) continue
        const group = model.group || '默认模型池'
        const name = model.name || model.id || 'model'
        const resetsAt = model.resetsAt ?? model.resets_at
        const cur = grouped.get(group)
        if (!cur) grouped.set(group, { models: [name], lowest: clampPct(pct), resetsAt })
        else {
          cur.models.push(name)
          cur.lowest = Math.min(cur.lowest, clampPct(pct))
          cur.resetsAt ??= resetsAt
        }
      }
      const pools: QuotaPool[] = [...grouped.entries()].map(([group, info]) => ({
        group,
        models: [...new Set(info.models)],
        windows: [{ id: 'rolling', label: '滚动窗口', remainingPct: info.lowest, ...(info.resetsAt ? { resetsAt: info.resetsAt } : {}) }],
      }))
      if (pools.length) return { ...base, status: 'ok', ...(parsed.plan ? { plan: parsed.plan } : {}), pools }
    }
    return { ...base, status: 'degraded', note: 'Antigravity 返回格式中未包含周期配额字段' }
  } catch {
    return { ...base, status: 'error', note: '解析 Antigravity 额度输出失败' }
  }
}

export async function collectAgyQuota(options: QuotaCollectorOptions = {}): Promise<AgentQuota | undefined> {
  if (!options.allowCliProbe) return undefined
  const nowStr = (options.now ?? (() => new Date()))().toISOString()
  const run = options.execCli ?? (async (bin, args, timeout) => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, { timeout })
      return { stdout, stderr, exitCode: 0 }
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; code?: number | string }
      if (err.code === 'ENOENT') return { stdout: '', stderr: 'ENOENT', exitCode: -1 }
      return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: typeof err.code === 'number' ? err.code : 1 }
    }
  })
  const res = await run('agy', ['-p', '/usage', '--output-format', 'json'], AGY_TIMEOUT_MS)
  if (res.exitCode === -1 && res.stderr === 'ENOENT') return undefined
  return parseAgyUsageOutput(res.stdout, res.stderr, res.exitCode, nowStr)
}
