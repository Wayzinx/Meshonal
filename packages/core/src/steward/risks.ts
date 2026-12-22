import type { Risk, RiskStateRequest, StewardPrefs } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import { computeRisks, type ComputedRisk } from '../insights/risks.js'
import { type ExtraRisks, type StewardDeps, timestamp, StewardError } from './contracts.js'
import { StewardStore } from './store.js'

const riskCache = new Map<string, { until: number; pending: Promise<Array<ComputedRisk | Risk>> }>()
/** 算一遍要读全部运行和评测记录；首页、待办、管家会接连来问，cacheForMs 内共用同一份结果。 */
function computedRisks(space: { id: string; stores: ProjectStores }, now: Date, extra: ExtraRisks | undefined, cacheForMs: number): Promise<Array<ComputedRisk | Risk>> {
  const key = space.stores.projectDir
  const cached = cacheForMs ? riskCache.get(key) : undefined
  if (cached && cached.until > now.getTime()) return cached.pending
  const pending = (async () => [...await computeRisks(space.stores, space.id, now), ...await extra?.(space) ?? []])()
  if (!cacheForMs) return pending
  if (riskCache.size >= 1000) riskCache.delete(riskCache.keys().next().value!)
  riskCache.set(key, { until: now.getTime() + cacheForMs, pending })
  void pending.catch(() => riskCache.delete(key))
  return pending
}
interface StoredRisk extends Risk {
  lastNotifiedAt?: string
  lastNotifiedDetail?: string
}
const DETAIL_CHANGE_NOTIFY_KINDS = new Set<Risk['kind']>(['repeat-failure', 'gate-failed', 'review-stuck'])
export function isQuiet(prefs: StewardPrefs, now: Date): boolean {
  if (!prefs.quietHours) return false
  const minute = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    { from, to } = prefs.quietHours
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to
}
export async function refreshRisks(
  deps: StewardDeps,
  store: StewardStore,
  cacheForMs = 0,
): Promise<Risk[]> {
  const spaces = await deps.spaces(),
    now = deps.now?.() ?? new Date(),
    at = now.toISOString()
  const computed = (await Promise.all(spaces.filter((space) => !space.archived)
    .map(async (summary) => computedRisks(await deps.open(summary.id), now, deps.extraRisks, cacheForMs)))).flat()
  return store.serial(async () => {
    const previous = (await store.read<Record<string, StoredRisk>>('risks.json')) ?? {},
      prefs = await store.prefs()
    const next: Record<string, StoredRisk> = {},
      muted = new Set(prefs.mutedSpaces),
      quiet = isQuiet(prefs, now)
    const unique = new Map<string, (typeof computed)[number]>()
    for (const risk of computed)
      if (!unique.has(risk.key) || risk.level === 'high') unique.set(risk.key, risk)
    for (const current of unique.values()) {
      const old = previous[current.key]
      const state =
        !old ||
        old.state === 'resolved' ||
        (old.state === 'snoozed' && Date.parse(old.snoozedUntil ?? '') <= now.getTime())
          ? 'open'
          : old.state
      const risk: StoredRisk = {
        ...current,
        state,
        firstSeenAt: old?.firstSeenAt ?? at,
        lastSeenAt: at,
        snoozedUntil: old?.snoozedUntil,
        notifiedLevel: old?.notifiedLevel,
        lastNotifiedAt: old?.lastNotifiedAt,
        lastNotifiedDetail: old?.lastNotifiedDetail,
      }
      const escalated = old?.notifiedLevel === 'medium' && risk.level === 'high'
      const detailChanged = Boolean(
        old?.notifiedLevel &&
        old.state === 'open' &&
        DETAIL_CHANGE_NOTIFY_KINDS.has(risk.kind) &&
        risk.detail !== (old.lastNotifiedDetail ?? old.detail),
      )
      if (
        state === 'open' &&
        !muted.has(risk.spaceId) &&
        !quiet &&
        (!old?.notifiedLevel ||
          old.state === 'resolved' ||
          old.state === 'snoozed' ||
          escalated ||
          detailChanged ||
          now.getTime() - Date.parse(old.lastNotifiedAt ?? '') >= 86400000)
      ) {
        risk.notifiedLevel = risk.level
        risk.lastNotifiedAt = at
        risk.lastNotifiedDetail = risk.detail
        await store.feed({ type: 'risk', at, risk, change: escalated ? 'escalated' : 'new' })
        await store.append('metrics.jsonl', {
          at,
          feature: 'steward.digest',
          type: 'risk.notified',
          detail: { key: risk.key, kind: risk.kind },
        })
      }
      next[risk.key] = risk
    }
    const visible = new Set(spaces.map((space) => space.id))
    for (const old of Object.values(previous))
      if (!next[old.key] && visible.has(old.spaceId)) {
        next[old.key] = { ...old, state: 'resolved' }
        if (old.state !== 'resolved')
          await store.append('metrics.jsonl', {
            at,
            feature: 'steward.digest',
            type: 'risk.resolved',
            ms: now.getTime() - Date.parse(old.firstSeenAt),
            detail: { key: old.key, kind: old.kind },
          })
        if (old.state !== 'resolved' && !muted.has(old.spaceId) && !quiet)
          await store.feed({ type: 'risk', at, risk: next[old.key]!, change: 'resolved' })
      }
    await store.write('risks.json', next)
    return Object.values(next)
  })
}
const OPEN_RISKS_TTL_MS = 15_000
/** 空间里还开着的风险：现算的结果套上总管记下的「稍后提醒 / 忽略」。只读，不发提醒，也不改记录。 */
export async function openRisks(store: StewardStore, space: { id: string; stores: ProjectStores }, now: Date, extra?: ExtraRisks): Promise<Risk[]> {
  const [computed, known] = await Promise.all([computedRisks(space, now, extra, OPEN_RISKS_TTL_MS), store.read<Record<string, StoredRisk>>('risks.json')])
  const muted = (risk: StoredRisk | undefined) => risk?.state === 'ignored' || (risk?.state === 'snoozed' && Date.parse(risk.snoozedUntil ?? '') > now.getTime())
  return computed.filter((risk) => !muted(known?.[risk.key])).map((risk) => ({ ...risk, state: 'open' as const, firstSeenAt: known?.[risk.key]?.firstSeenAt ?? risk.firstSeenAt }))
}
export async function setRiskState(
  deps: StewardDeps,
  store: StewardStore,
  key: string,
  input: RiskStateRequest,
): Promise<Risk> {
  return store.serial(async () => {
    if (!['open', 'snoozed', 'ignored'].includes(input.state))
      throw new StewardError(400, '风险状态不合法，请重新选择')
    if (
      input.state === 'snoozed' &&
      (!input.until ||
        !Number.isFinite(Date.parse(input.until)) ||
        Date.parse(input.until) <= Date.parse(timestamp(deps)))
    )
      throw new StewardError(400, '稍后提醒需要一个未来时间，请重新选择')
    const risks = (await store.read<Record<string, StoredRisk>>('risks.json')) ?? {},
      risk = risks[key]
    if (!risk) throw new StewardError(404, '风险不存在，请刷新列表')
    risk.state = input.state
    risk.snoozedUntil = input.state === 'snoozed' ? input.until : undefined
    await store.write('risks.json', risks)
    await store.append('metrics.jsonl', {
      at: timestamp(deps),
      feature: 'steward.digest',
      type: input.state,
      detail: { key, kind: risk.kind },
      reason: input.reason ?? '用户调整提醒',
      ms: Date.parse(timestamp(deps)) - Date.parse(risk.firstSeenAt),
    })
    return risk
  })
}
