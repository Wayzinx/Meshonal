import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ScopedBudgetPolicy } from '../types.js'
import { withFileLock } from '../store/file-lock.js'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'

interface BudgetEntry {
  id: string
  policyId: string
  periodKey: string
  tokens: number
  costUsd: number
  status: 'reserved' | 'settled'
  createdAt: string
  settledAt?: string
}

interface BudgetLedger {
  version: 1
  entries: BudgetEntry[]
}

function ledgerFile(meshonalDir: string): string {
  return join(meshonalDir, 'budgets', 'ledger.json')
}

function periodKeyFor(period: ScopedBudgetPolicy['period'], now = new Date()): string {
  return period === 'monthly' ? now.toISOString().slice(0, 7) : 'lifetime'
}

export function policyMatchesScope(
  policy: ScopedBudgetPolicy,
  ctx: { role?: string; requirementId?: string },
): boolean {
  if (policy.scope.kind === 'space') return true
  if (policy.scope.kind === 'role') return ctx.role === policy.scope.role
  return ctx.requirementId === policy.scope.requirementId
}

async function readLedger(meshonalDir: string): Promise<BudgetLedger> {
  const data = await readJsonFile<BudgetLedger>(ledgerFile(meshonalDir))
  return data?.version === 1 && Array.isArray(data.entries) ? data : { version: 1, entries: [] }
}

export interface ScopedBudgetCheckResult {
  allowed: boolean
  reservationIds: string[]
  warnings: Array<{ policyId: string; ratio: number }>
  exhaustedPolicyId?: string
  reason?: string
}

/**
 * 跨运行多层预算预留（docs/design/41 §3.5）：
 * 在文件锁内原子核对全部命中的 space / role / requirement 预算，避免多并发运行同时穿透硬上限。
 */
export async function reserveScopedBudget(
  meshonalDir: string,
  policies: ScopedBudgetPolicy[],
  ctx: { role?: string; requirementId?: string; estimatedTokens?: number; estimatedCostUsd?: number; now?: Date },
): Promise<ScopedBudgetCheckResult> {
  const matched = policies.filter((p) => policyMatchesScope(p, ctx))
  if (!matched.length) return { allowed: true, reservationIds: [], warnings: [] }

  const file = ledgerFile(meshonalDir)
  await mkdir(join(meshonalDir, 'budgets'), { recursive: true })
  const now = ctx.now ?? new Date()
  const estTokens = Math.max(0, ctx.estimatedTokens ?? 0)
  const estCost = Math.max(0, ctx.estimatedCostUsd ?? 0)

  return withFileLock(file, async () => {
    const ledger = await readLedger(meshonalDir)
    const warnings: Array<{ policyId: string; ratio: number }> = []
    const newEntries: BudgetEntry[] = []

    for (const p of matched) {
      const pk = periodKeyFor(p.period, now)
      const used = ledger.entries
        .filter((e) => e.policyId === p.id && e.periodKey === pk)
        .reduce((acc, e) => ({ tokens: acc.tokens + e.tokens, costUsd: acc.costUsd + e.costUsd }), { tokens: 0, costUsd: 0 })
      const nextTokens = used.tokens + estTokens
      const nextCost = used.costUsd + estCost
      const tokenRatio = p.maxTokens !== undefined ? (p.maxTokens === 0 ? (nextTokens > 0 ? Infinity : 0) : nextTokens / p.maxTokens) : 0
      const costRatio = p.maxCostUsd !== undefined ? (p.maxCostUsd === 0 ? (nextCost > 0 ? Infinity : 0) : nextCost / p.maxCostUsd) : 0
      const ratio = Math.max(tokenRatio, costRatio)

      if (ratio >= 1 && p.hardStop !== false) {
        return {
          allowed: false,
          reservationIds: [],
          warnings,
          exhaustedPolicyId: p.id,
          reason: `预算策略 ${p.id}（${p.scope.kind}/${p.period}）已达上限（${Math.round(ratio * 100)}%）`,
        }
      }
      if (ratio >= (p.warnAtRatio ?? 0.8)) {
        warnings.push({ policyId: p.id, ratio: Number(ratio.toFixed(3)) })
      }
      newEntries.push({
        id: `res_${randomUUID().slice(0, 10)}`,
        policyId: p.id,
        periodKey: pk,
        tokens: estTokens,
        costUsd: estCost,
        status: 'reserved',
        createdAt: now.toISOString(),
      })
    }

    ledger.entries.push(...newEntries)
    await writeFileAtomic(file, `${JSON.stringify(ledger, null, 2)}\n`)
    return { allowed: true, reservationIds: newEntries.map((e) => e.id), warnings }
  })
}

export async function settleScopedBudget(
  meshonalDir: string,
  reservationIds: string[],
  actual: { tokens: number; costUsd: number },
): Promise<void> {
  if (!reservationIds.length) return
  const file = ledgerFile(meshonalDir)
  const idSet = new Set(reservationIds)
  await withFileLock(file, async () => {
    const ledger = await readLedger(meshonalDir)
    const nowIso = new Date().toISOString()
    for (const entry of ledger.entries) {
      if (!idSet.has(entry.id)) continue
      entry.tokens = Math.max(0, actual.tokens)
      entry.costUsd = Math.max(0, actual.costUsd)
      entry.status = 'settled'
      entry.settledAt = nowIso
    }
    await writeFileAtomic(file, `${JSON.stringify(ledger, null, 2)}\n`)
  })
}

export async function scopedBudgetStatus(
  meshonalDir: string,
  policies: ScopedBudgetPolicy[],
  now = new Date(),
): Promise<Array<{ policy: ScopedBudgetPolicy; periodKey: string; usedTokens: number; usedCostUsd: number; reservedCount: number; ratio: number }>> {
  const ledger = await readLedger(meshonalDir)
  return policies.map((policy) => {
    const periodKey = periodKeyFor(policy.period, now)
    const rows = ledger.entries.filter((e) => e.policyId === policy.id && e.periodKey === periodKey)
    const usedTokens = rows.reduce((s, r) => s + r.tokens, 0)
    const usedCostUsd = Number(rows.reduce((s, r) => s + r.costUsd, 0).toFixed(4))
    const reservedCount = rows.filter((r) => r.status === 'reserved').length
    const ratio = Math.max(policy.maxTokens ? usedTokens / policy.maxTokens : 0, policy.maxCostUsd ? usedCostUsd / policy.maxCostUsd : 0)
    return { policy, periodKey, usedTokens, usedCostUsd, reservedCount, ratio: Number(ratio.toFixed(3)) }
  })
}
