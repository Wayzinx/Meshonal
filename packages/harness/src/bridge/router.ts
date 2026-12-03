import type { ProviderConfig, ProviderGroupConfig, ProviderGroupMember } from '@meshonal/core'

export interface ResolvedGroupCandidate {
  key: string
  providerId: string
  provider: ProviderConfig
  modelOverride?: string
  weight: number
  backupOnly: boolean
}

interface MemberStats {
  calls: number
  ewmaLatencyMs: number
  cooldownUntil: number
}

interface StickyEntry {
  memberKey: string
  expiresAt: number
}

/** 静态检查 providerGroups 是否存在嵌套环或引用不存在的 provider。 */
export function validateProviderGroups(
  groups: Record<string, ProviderGroupConfig>,
  providers: Record<string, ProviderConfig>,
): string[] {
  const errors: string[] = []
  const visit = (id: string, stack: string[]) => {
    const group = groups[id]
    if (!group) return
    if (!group.members.length) {
      errors.push(`路由组 ${id} 至少需要 1 个上游成员`)
      return
    }
    for (const member of group.members) {
      if (member.provider.startsWith('group:')) {
        const refId = member.provider.slice('group:'.length)
        if (!groups[refId]) {
          errors.push(`路由组 ${id} 引用了不存在的子路由组 ${refId}`)
        } else if (stack.includes(refId)) {
          errors.push(`路由组存在循环引用：${[...stack, refId].join(' -> ')}`)
        } else {
          visit(refId, [...stack, refId])
        }
      } else if (!providers[member.provider]) {
        errors.push(`路由组 ${id} 引用了不存在的 provider：${member.provider}`)
      }
    }
  }
  for (const id of Object.keys(groups)) visit(id, [id])
  return errors
}

/**
 * 合规多上游 API 路由组调度器（docs/design/38 §3.2）：
 * - 仅面向用户显式配置的 API Provider / 多 Key；绝不读取或轮换个人订阅登录态；
 * - 支持 Prompt-Cache 粘性亲和（默认 300s 锁定同上游）与请求内故障转移候选排序。
 */
export class ProviderGroupRouter {
  private readonly stats = new Map<string, MemberStats>()
  private readonly sticky = new Map<string, StickyEntry>()

  resolveCandidates(
    groupId: string,
    group: ProviderGroupConfig,
    providers: Record<string, ProviderConfig>,
    allGroups: Record<string, ProviderGroupConfig> = {},
  ): ResolvedGroupCandidate[] {
    const out: ResolvedGroupCandidate[] = []
    const expand = (members: ProviderGroupMember[], seen: Set<string>, inheritedBackup: boolean) => {
      for (const m of members) {
        const isBackup = inheritedBackup || Boolean(m.backupOnly)
        if (m.provider.startsWith('group:')) {
          const subId = m.provider.slice('group:'.length)
          if (seen.has(subId) || !allGroups[subId]) continue
          seen.add(subId)
          expand(allGroups[subId]!.members, seen, isBackup)
          continue
        }
        const base = providers[m.provider]
        if (!base) continue
        const effective: ProviderConfig = m.apiKeyEnv ? { ...base, apiKeyEnv: m.apiKeyEnv } : base
        const key = `${groupId}|${m.provider}|${m.apiKeyEnv ?? base.apiKeyEnv ?? ''}|${m.model ?? ''}`
        out.push({
          key,
          providerId: m.provider,
          provider: effective,
          modelOverride: m.model,
          weight: Math.max(1, m.weight ?? 1),
          backupOnly: isBackup,
        })
      }
    }
    expand(group.members, new Set([groupId]), false)
    return out
  }

  /**
   * 按策略 + 缓存粘性 + 冷却过滤，返回本次请求按优先级排列的候选上游列表（首项为主选，后续为请求内故障转移候选）。
   */
  planAttemptOrder(
    groupId: string,
    group: ProviderGroupConfig,
    candidates: ResolvedGroupCandidate[],
    opts: { affinityKey?: string; now?: number } = {},
  ): ResolvedGroupCandidate[] {
    const now = opts.now ?? Date.now()
    const isCool = (c: ResolvedGroupCandidate) => (this.stats.get(c.key)?.cooldownUntil ?? 0) <= now

    const healthyPrimary = candidates.filter((c) => !c.backupOnly && isCool(c))
    const healthyBackup = candidates.filter((c) => c.backupOnly && isCool(c))
    const cooling = candidates.filter((c) => !isCool(c))

    const sortBucket = (list: ResolvedGroupCandidate[]): ResolvedGroupCandidate[] => {
      if (list.length <= 1 || group.strategy === 'order') return [...list]
      if (group.strategy === 'least_used') {
        return [...list].sort((a, b) => (this.stats.get(a.key)?.calls ?? 0) - (this.stats.get(b.key)?.calls ?? 0))
      }
      if (group.strategy === 'latency') {
        return [...list].sort(
          (a, b) => (this.stats.get(a.key)?.ewmaLatencyMs ?? 0) - (this.stats.get(b.key)?.ewmaLatencyMs ?? 0),
        )
      }
      // weighted：按 (calls / weight) 最小优先，确定性加权均衡
      return [...list].sort((a, b) => {
        const ra = (this.stats.get(a.key)?.calls ?? 0) / a.weight
        const rb = (this.stats.get(b.key)?.calls ?? 0) / b.weight
        return ra - rb
      })
    }

    const ordered = [...sortBucket(healthyPrimary), ...sortBucket(healthyBackup), ...cooling]

    // Prompt-Cache 粘性亲和：同一会话在缓存 TTL 内且该上游仍健康，置顶锁定
    if (opts.affinityKey) {
      const pin = this.sticky.get(`${groupId}:${opts.affinityKey}`)
      if (pin && pin.expiresAt > now) {
        const idx = ordered.findIndex((c) => c.key === pin.memberKey && isCool(c))
        if (idx > 0) {
          const [chosen] = ordered.splice(idx, 1)
          ordered.unshift(chosen!)
        }
      }
    }

    return ordered
  }

  recordSuccess(groupId: string, candidate: ResolvedGroupCandidate, latencyMs: number, opts: { affinityKey?: string; cacheStickySec?: number; now?: number } = {}): void {
    const now = opts.now ?? Date.now()
    const prev = this.stats.get(candidate.key) ?? { calls: 0, ewmaLatencyMs: latencyMs, cooldownUntil: 0 }
    this.stats.set(candidate.key, {
      calls: prev.calls + 1,
      ewmaLatencyMs: prev.calls === 0 ? latencyMs : Math.round(prev.ewmaLatencyMs * 0.7 + latencyMs * 0.3),
      cooldownUntil: 0,
    })
    if (opts.affinityKey) {
      const ttlMs = Math.max(0, (opts.cacheStickySec ?? 300) * 1000)
      if (ttlMs > 0) this.sticky.set(`${groupId}:${opts.affinityKey}`, { memberKey: candidate.key, expiresAt: now + ttlMs })
    }
  }

  recordFailure(candidate: ResolvedGroupCandidate, cooldownMs: number, now = Date.now()): void {
    const prev = this.stats.get(candidate.key) ?? { calls: 0, ewmaLatencyMs: 0, cooldownUntil: 0 }
    this.stats.set(candidate.key, {
      ...prev,
      cooldownUntil: now + Math.max(1000, cooldownMs),
    })
  }
}
