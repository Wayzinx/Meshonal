import type { DispatchCandidate } from '../types.js'

/** 一个候选此刻的情况（docs/design/49 §2）；怎么取到这些数见 dispatch.ts。 */
export interface DispatchFacts {
  /** 适配器 id，远端的带 remote: 前缀。 */
  harness: string
  model?: string
  provider?: string
  position: number
  /** 上一轮会话在它这里。 */
  session?: boolean
  /** 这个角色最近交给它的成绩。 */
  record: { ok: number; total: number }
  /** 自带订阅的剩余额度百分比；查不到为空。 */
  quotaPct?: number
  excluded?: string
}

export interface HarnessLoad { active: number; limit: number; full: boolean }

type Factor = NonNullable<DispatchCandidate['factors']>[number]

const SESSION = 100
const ORDER = [30, 20, 10]
const RECORD = 40
const QUOTA = 20
const LOAD = 10
const FULL = -30

export const orderName = (position: number): string => position === 0 ? '主选' : `第 ${position} 备用`

function recordFactor({ ok, total }: DispatchFacts['record']): Factor {
  // 垫上 5 次里成 4 次：没用过的不吃亏，偶尔失败一次也不至于换人
  const points = Math.round(RECORD * (ok + 4) / (total + 5))
  return { name: 'record', points, detail: total ? `这个角色最近 ${total} 次成了 ${ok} 次` : '这个角色还没用过它' }
}

function quotaFactor(pct: number | undefined): Factor {
  if (pct === undefined) return { name: 'quota', points: 15, detail: '剩余额度未知' }
  return { name: 'quota', points: Math.round(QUOTA * Math.min(1, Math.max(0, pct) / 50)), detail: `剩余额度 ${Math.round(pct)}%` }
}

function loadFactor({ active, limit, full }: HarnessLoad): Factor {
  if (full) return { name: 'load', points: FULL, detail: `已排满（${active}/${limit}）` }
  return { name: 'load', points: Math.round(LOAD * (1 - Math.min(1, active / limit))), detail: active ? `正在跑 ${active} 个` : '空闲' }
}

/** 候选的名次：能用的按得分从高到低，同分按配置顺序；排除的放最后。没有数据时等于配置顺序。 */
export function rankCandidates(facts: DispatchFacts[], load: (harness: string) => HarnessLoad, strategy: 'auto' | 'ordered'): DispatchCandidate[] {
  const candidates = facts.map((fact): DispatchCandidate => {
    const base = { harness: fact.harness, model: fact.model, provider: fact.provider, position: fact.position }
    if (fact.excluded) return { ...base, excluded: fact.excluded }
    if (strategy === 'ordered') return base
    const factors: Factor[] = [
      ...(fact.session ? [{ name: 'session' as const, points: SESSION, detail: '上一轮会话在它这里，接着干' }] : []),
      { name: 'order', points: ORDER[fact.position] ?? 0, detail: orderName(fact.position) },
      recordFactor(fact.record), quotaFactor(fact.quotaPct), loadFactor(load(fact.harness)),
    ]
    return { ...base, score: factors.reduce((sum, factor) => sum + factor.points, 0), factors }
  })
  return candidates.sort((a, b) => Number(!!a.excluded) - Number(!!b.excluded) || (b.score ?? 0) - (a.score ?? 0) || a.position - b.position)
}
