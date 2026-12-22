import { formatMoment, MAX_RESET_WAIT_MS, resetGraceMs } from '../engine/retry-at.js'
import { LeadTurnError } from '../lead/contracts.js'
import type { GoalDriveCircuit, GoalDrivePatch, GoalDriveRecord } from './drive.js'

/** 连续同类环境失败达到该次数后打开熔断；Lead 自己连着没跑成到这个次数就停下等人。 */
export const GOAL_CIRCUIT_THRESHOLD = 3

export interface FailureTiming {
  failureBaseMs: number
  failureMaxMs: number
  /** 环境故障熔断的首次冷却；半开探测再失败时翻倍，直到 circuitMaxMs。 */
  circuitBaseMs: number
  circuitMaxMs: number
}

const iso = (ms: number) => new Date(ms).toISOString()

/** 一回合没跑成以后怎么办：执行器的问题退避、熔断到恢复；Lead 自己的问题试几次就停下等人。 */
export function failurePatch(record: GoalDriveRecord, error: unknown, selector: string | undefined, at: number, timing: FailureTiming): GoalDrivePatch {
  const failures = record.failures + 1
  const cause = error instanceof Error ? error.message : String(error)
  const kind = error instanceof LeadTurnError ? error.envKind : undefined
  const backoff = () => iso(at + Math.min(timing.failureMaxMs, timing.failureBaseMs * 2 ** (failures - 1)))
  // 零计数标记：明确这是业务失败，不是“旧记录没有熔断字段”，避免被迁移逻辑误当历史环境故障。
  const business: GoalDriveCircuit = { fingerprint: 'business', kind: '业务失败', count: 0 }
  if (!kind) {
    return failures >= GOAL_CIRCUIT_THRESHOLD
      ? { phase: 'blocked', reason: `Lead 连着 ${failures} 回合没跑成，先停下等你看：${cause.slice(0, 200)}`, failures, nextWakeAt: undefined, lease: undefined,
          news: undefined, seen: { ...record.seen, at: iso(at) }, circuit: business }
      : { phase: 'error', reason: `这一回合没跑成，隔一会儿再试：${cause.slice(0, 200)}`, failures, nextWakeAt: backoff(), lease: undefined, circuit: business }
  }
  const previous = record.circuit
  const same = previous?.fingerprint === kind
  const count = same ? (previous?.count ?? 0) + 1 : 1
  const failed = { fingerprint: kind, kind, count, lastFailureAt: iso(at), lastCause: cause.slice(0, 300), ...(selector ? { selector } : {}) }
  const open = (reason: string, retryAt: number, circuit: GoalDriveCircuit): GoalDrivePatch =>
    ({ phase: 'error', reason, failures, nextWakeAt: iso(retryAt), lease: undefined, circuit: { ...circuit, retryAt: iso(retryAt) } })
  const resetAt = error instanceof LeadTurnError ? error.retryAt : undefined
  if (resetAt !== undefined && resetAt > at) {
    // 厂商给了恢复时间：直接熔断到那个时刻，不用连撞 3 次；到点半开探测一次，成功就续跑。
    const retryAt = Math.min(at + MAX_RESET_WAIT_MS, resetAt + resetGraceMs(resetAt - at))
    return open(`${kind}，预计 ${formatMoment(resetAt)} 恢复，到点自动接着做`, retryAt,
      { ...(same && previous ? previous : {}), ...failed, openedAt: iso(at), cooldownMs: retryAt - at, probes: previous?.openedAt ? (previous.probes ?? 0) + 1 : 0 })
  }
  if (previous?.openedAt && previous.retryAt) {
    // 半开探测仍失败：冷却翻倍，继续熔断；不重复调用，也不刷群消息。
    const cooldownMs = Math.min((previous.cooldownMs ?? timing.circuitBaseMs) * 2, timing.circuitMaxMs)
    const retryAt = at + cooldownMs
    return open(`又试了一次还是不行（${kind}），再停久一点：${cause.slice(0, 160)}`, retryAt,
      { ...previous, ...failed, probes: (previous.probes ?? 0) + 1, cooldownMs })
  }
  if (count >= GOAL_CIRCUIT_THRESHOLD) {
    const retryAt = at + timing.circuitBaseMs
    return open(`连着 ${count} 回合没跑成（${kind}），先停一阵再试：${cause.slice(0, 160)}`, retryAt,
      { ...failed, openedAt: iso(at), cooldownMs: timing.circuitBaseMs, probes: 0 })
  }
  return { phase: 'error', reason: `这一回合没跑成（${kind}），隔一会儿再试：${cause.slice(0, 160)}`, failures, nextWakeAt: backoff(), lease: undefined,
    circuit: { ...(same && previous ? previous : {}), ...failed } }
}
