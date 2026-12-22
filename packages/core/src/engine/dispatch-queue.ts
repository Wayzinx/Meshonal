import { resolve } from 'node:path'
import type { SchedulingConfig } from '../types.js'
import type { HarnessLoad } from './dispatch-rank.js'

export const DEFAULT_SPACE_LIMIT = 8
/** 有人在等回话：不排队，但占名额，后面的节点让路。 */
export const INTERACTIVE = Infinity
/** 每等一分钟加一分，免得卡住步骤少的活一直轮不到。 */
const AGING_MS = 60_000

/** 正在跑或在排队的一次执行器调用，给设置页和节点详情看。 */
export interface DispatchEntry {
  /** 谁发起的：节点标题、"管家对话"。 */
  title: string
  role?: string
  runId?: string
  nodeId?: string
}
export interface DispatchSlot {
  harness: string
  waitedMs: number
  release(): void
  /** 等人回话这类时间不占名额；等到了直接接着用，不重新排队。 */
  yield<T>(fn: () => Promise<T>): Promise<T>
}
export interface DispatchQueueView {
  space: { active: number; limit: number }
  harnesses: Array<{ harness: string; active: number; limit?: number }>
  active: Array<DispatchEntry & { harness: string; since: number }>
  waiting: Array<DispatchEntry & { since: number; reason: string }>
}
interface Request {
  entry: DispatchEntry
  /** 数字越大越先；INTERACTIVE 直接放行。 */
  priority: number
  /** 按此刻的负载挑一个有空位的执行器；都没有返回 undefined 接着等。 */
  pick(load: (harness: string) => HarnessLoad): string | undefined
  signal?: AbortSignal
}
interface Waiter extends Request { since: number; reason: string; grant(harness: string): void }
interface Active { entry: DispatchEntry; harness: string; since: number }

/** 一个空间的所有运行共用的名额（docs/design/49 §3）；同一进程内有效。 */
export class DispatchQueue {
  private readonly active = new Set<Active>()
  private readonly waiting = new Set<Waiter>()
  private limits: NonNullable<SchedulingConfig['limits']> = {}

  configure(limits: SchedulingConfig['limits']): void {
    this.limits = limits ?? {}
    this.drain()
  }

  get spaceLimit(): number { return this.limits.space ?? DEFAULT_SPACE_LIMIT }

  readonly load = (harness: string): HarnessLoad => {
    const active = [...this.active].filter(item => item.harness === harness).length
    const own = this.limits.harness?.[harness]
    return { active, limit: own ?? this.spaceLimit, full: own !== undefined && active >= own }
  }

  /** 有空位立刻拿到 slot；没有则给出原因和一个等待中的 promise。 */
  enter(request: Request): { slot: DispatchSlot } | { reason: string; slot: Promise<DispatchSlot> } {
    request.signal?.throwIfAborted()
    const since = Date.now()
    const harness = this.tryPick(request)
    if (harness !== undefined) return { slot: this.take(request.entry, harness, since) }
    const reason = this.active.size >= this.spaceLimit ? `空间里已有 ${this.active.size} 个 Agent 在跑（上限 ${this.spaceLimit}）` : '能用的执行器都排满了'
    const slot = new Promise<DispatchSlot>((resolvePromise, reject) => {
      const onAbort = () => { this.waiting.delete(waiter); reject(request.signal!.reason) }
      const waiter: Waiter = { ...request, since, reason, grant: (granted) => {
        this.waiting.delete(waiter)
        request.signal?.removeEventListener('abort', onAbort)
        resolvePromise(this.take(request.entry, granted, since))
      } }
      this.waiting.add(waiter)
      request.signal?.addEventListener('abort', onAbort, { once: true })
    })
    // 调用方可能还没来得及等它就被取消了
    void slot.catch(() => undefined)
    return { reason, slot }
  }

  /** 对话类调用：直接开始，跑完释放。 */
  async interactive<T>(entry: DispatchEntry, harness: string, fn: () => Promise<T>): Promise<T> {
    const slot = this.take(entry, harness, Date.now())
    try { return await fn() } finally { slot.release() }
  }

  view(): DispatchQueueView {
    const names = new Set([...[...this.active].map(item => item.harness), ...Object.keys(this.limits.harness ?? {})])
    return {
      space: { active: this.active.size, limit: this.spaceLimit },
      harnesses: [...names].sort().map(harness => ({ harness, active: this.load(harness).active, ...(this.limits.harness?.[harness] === undefined ? {} : { limit: this.limits.harness[harness] }) })),
      active: [...this.active].map(({ entry, harness, since }) => ({ ...entry, harness, since })),
      waiting: this.ordered().map(({ entry, since, reason }) => ({ ...entry, since, reason })),
    }
  }

  private tryPick(request: Request): string | undefined {
    if (request.priority !== INTERACTIVE && this.active.size >= this.spaceLimit) return undefined
    return request.pick(request.priority === INTERACTIVE ? harness => ({ ...this.load(harness), full: false }) : this.load)
  }

  private take(entry: DispatchEntry, harness: string, since: number): DispatchSlot {
    let item: Active | undefined = { entry, harness, since: Date.now() }
    this.active.add(item)
    const waitedMs = item.since - since
    const release = () => {
      if (!item) return
      this.active.delete(item)
      item = undefined
      this.drain()
    }
    return { harness, waitedMs, release, yield: async (fn) => {
      release()
      try { return await fn() } finally {
        item = { entry, harness, since: Date.now() }
        this.active.add(item)
      }
    } }
  }

  private ordered(now = Date.now()): Waiter[] {
    const weight = (waiter: Waiter) => waiter.priority + Math.floor((now - waiter.since) / AGING_MS)
    return [...this.waiting].sort((a, b) => weight(b) - weight(a) || a.since - b.since)
  }

  private drain(): void {
    for (const waiter of this.ordered()) {
      const harness = this.tryPick(waiter)
      if (harness !== undefined) waiter.grant(harness)
    }
  }
}

const queues = new Map<string, DispatchQueue>()

export function dispatchQueue(meshonalDir: string): DispatchQueue {
  const key = resolve(meshonalDir)
  let queue = queues.get(key)
  if (!queue) queues.set(key, queue = new DispatchQueue())
  return queue
}
