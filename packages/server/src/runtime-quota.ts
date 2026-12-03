import { join } from 'node:path'
import { readCachedQuotaSnapshot, writeCachedQuotaSnapshot, type AgentQuota, type ProjectStores, type QuotaSnapshot } from '@meshonal/core'
import { collectLocalFastQuotas, collectSubscriptionQuotas, reconcileQuotaAgent, type QuotaCollectorOptions } from '@meshonal/harness'

const STALE_TTL_MS = 3 * 60_000
const MANUAL_COOLDOWN_MS = 30_000
const SETTLED_CLI_DEBOUNCE_MS = 5 * 60_000

export interface RuntimeQuotaOptions {
  now?: () => Date
  collector?: (opts: QuotaCollectorOptions & { previous?: AgentQuota[]; targets?: string[] }) => Promise<AgentQuota[]>
  fastCollector?: (opts: Omit<QuotaCollectorOptions, 'allowCliProbe'> & { previous?: AgentQuota[] }) => Promise<AgentQuota[]>
}

interface SpaceQuotaState {
  loaded: boolean
  updatedAtMs: number
  lastManualRefreshMs: number
  lastSettledProbeMs: number
  agents: AgentQuota[]
  inFlight?: Promise<QuotaSnapshot>
}

export class RuntimeQuotaService {
  private readonly states = new Map<string, SpaceQuotaState>()
  private readonly now: () => Date
  private readonly collectAll: NonNullable<RuntimeQuotaOptions['collector']>
  private readonly collectFast: NonNullable<RuntimeQuotaOptions['fastCollector']>

  constructor(options: RuntimeQuotaOptions = {}) {
    this.now = options.now ?? (() => new Date())
    this.collectAll = options.collector ?? collectSubscriptionQuotas
    this.collectFast = options.fastCollector ?? collectLocalFastQuotas
  }

  private stateFor(meshonalDir: string): SpaceQuotaState {
    let state = this.states.get(meshonalDir)
    if (!state) {
      state = { loaded: false, updatedAtMs: 0, lastManualRefreshMs: 0, lastSettledProbeMs: 0, agents: [] }
      this.states.set(meshonalDir, state)
    }
    return state
  }

  private async ensureLoaded(stores: ProjectStores, state: SpaceQuotaState): Promise<void> {
    if (state.loaded) return
    state.loaded = true
    const cached = await readCachedQuotaSnapshot(stores.meshonalDir)
    if (cached?.agents.length) {
      state.agents = cached.agents
      const ts = cached.updatedAt ? Date.parse(cached.updatedAt) : 0
      if (Number.isFinite(ts) && ts > 0) state.updatedAtMs = ts
    }
  }

  private view(state: SpaceQuotaState): QuotaSnapshot {
    const nowMs = this.now().getTime()
    const stale = state.updatedAtMs === 0 || nowMs - state.updatedAtMs > STALE_TTL_MS
    const cooldownMs = Math.max(0, state.lastManualRefreshMs + MANUAL_COOLDOWN_MS - nowMs)
    return {
      ...(state.updatedAtMs > 0 ? { updatedAt: new Date(state.updatedAtMs).toISOString() } : {}),
      stale,
      refreshing: Boolean(state.inFlight),
      refreshCooldownSec: Math.ceil(cooldownMs / 1000),
      agents: state.agents.map(item => ({ ...item, ...(item.pools ? { pools: item.pools.map(p => ({ ...p, windows: p.windows.map(w => ({ ...w })) })) } : {}) })),
    }
  }

  private runSingleflight(stores: ProjectStores, state: SpaceQuotaState, allowCliProbe: boolean): Promise<QuotaSnapshot> {
    if (state.inFlight) return state.inFlight
    const cacheDir = join(stores.meshonalDir, 'cache')
    const work = (async () => {
      try {
        const nextAgents = await this.collectAll({
          cacheDir,
          allowCliProbe,
          previous: state.agents,
          now: this.now,
        })
        const merged = new Map(state.agents.map(item => [item.harness, item]))
        for (const item of nextAgents) merged.set(item.harness, reconcileQuotaAgent(merged.get(item.harness), item))
        state.agents = [...merged.values()]
        state.updatedAtMs = this.now().getTime()
        const snapshot = this.view(state)
        await writeCachedQuotaSnapshot(stores.meshonalDir, { ...snapshot, refreshing: false })
        return snapshot
      } finally {
        state.inFlight = undefined
      }
    })()
    state.inFlight = work
    return work
  }

  /** 按需读取：立即返回缓存，仅当缓存为空或过期超过 3 分钟时触发单飞后台刷新（零空闲轮询）。 */
  async get(stores: ProjectStores, sync = false): Promise<QuotaSnapshot> {
    const state = this.stateFor(stores.meshonalDir)
    await this.ensureLoaded(stores, state)
    const nowMs = this.now().getTime()
    const isStale = state.updatedAtMs === 0 || nowMs - state.updatedAtMs > STALE_TTL_MS
    if (isStale && !state.inFlight) {
      const pending = this.runSingleflight(stores, state, true)
      if (sync) return pending
      void pending.catch(() => {})
    }
    return this.view(state)
  }

  /** 手动强制刷新：带 30 秒冷却，防止频繁拉起本地探测命令。 */
  async refresh(stores: ProjectStores): Promise<QuotaSnapshot> {
    const state = this.stateFor(stores.meshonalDir)
    await this.ensureLoaded(stores, state)
    const nowMs = this.now().getTime()
    if (state.inFlight) return state.inFlight
    if (state.lastManualRefreshMs > 0 && nowMs - state.lastManualRefreshMs < MANUAL_COOLDOWN_MS) {
      return this.view(state)
    }
    state.lastManualRefreshMs = nowMs
    return this.runSingleflight(stores, state, true)
  }

  /** 任务完工后防抖刷新：Codex / Claude 走 0ms 本地文件读取，CLI 探测至少间隔 5 分钟。 */
  async onSettled(stores: ProjectStores): Promise<void> {
    const state = this.stateFor(stores.meshonalDir)
    await this.ensureLoaded(stores, state)
    if (state.inFlight) return
    const nowMs = this.now().getTime()
    const cacheDir = join(stores.meshonalDir, 'cache')
    const fast = await this.collectFast({ cacheDir, previous: state.agents, now: this.now }).catch(() => [])
    if (fast.length) {
      const merged = new Map(state.agents.map(item => [item.harness, item]))
      for (const item of fast) merged.set(item.harness, reconcileQuotaAgent(merged.get(item.harness), item))
      state.agents = [...merged.values()]
      state.updatedAtMs = nowMs
      await writeCachedQuotaSnapshot(stores.meshonalDir, { ...this.view(state), refreshing: false })
    }
    if (nowMs - state.lastSettledProbeMs >= SETTLED_CLI_DEBOUNCE_MS) {
      state.lastSettledProbeMs = nowMs
      void this.runSingleflight(stores, state, true).catch(() => {})
    }
  }
}
