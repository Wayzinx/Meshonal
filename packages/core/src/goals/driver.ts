import type { ProjectStores } from '../interfaces.js'
import { runLiveness } from '../engine/lease.js'
import { HARNESS_FAILURE_KINDS, harnessEnvFailure } from '../engine/harness-failure.js'
import { hasPendingRequirementProposal } from '../steward/proposal-guard.js'
import type { Requirement, RunState, Timestamp } from '../types.js'
import {
  acquireGoalDriveLease, driveView, goalDriveIds, readGoalDrive, saveGoalDriveRuntime,
  type GoalDriveCircuit, type GoalDriveNews, type GoalDrivePatch, type GoalDrivePhase, type GoalDriveRecord, type GoalDriveView,
} from './drive.js'
import { goalNews, isLeadRun } from './news.js'
import { fulfilled, observeOutcomes } from './observe.js'
import { failurePatch, GOAL_CIRCUIT_THRESHOLD, type FailureTiming } from './round-failure.js'
import { goalDefinitionHash, readGoalView, resumeGoalDriveIfIncomplete } from './service.js'
import { listCheckpoints } from './store.js'
import type { RequirementGoalView } from './types.js'

export { GOAL_CIRCUIT_THRESHOLD } from './round-failure.js'
export { GOAL_OBSERVATION_THRESHOLD } from './observe.js'

export interface GoalDriverTickInput {
  reason?: string
  drive?: GoalDriveView
  definitionHash?: string
}

export interface GoalDriverTickResult {
  run?: { runId: string }
  results: Array<{ action: string; ok: boolean; message: string }>
  /** 回合在队列内复查发现已不满足推进条件时的原因；此时没有产生 Lead 回合。 */
  skipped?: string
}

export interface GoalDriverLead {
  goalTick(requirementId: string, input?: GoalDriverTickInput): Promise<GoalDriverTickResult>
  /** 当前有效 selector 身份（含 fallback 链）；实际重配置清除旧路线的失败熔断。 */
  selectorIdentity?(): string
}

/** 上次有人参与或验收有进展之后，最多连着叫几回合 Lead；还没有进展就停下等人。 */
export const GOAL_ROUND_LIMIT = 8
const HOUR = 3_600_000
const RESUME_GRACE = 60_000

export interface GoalDriverOptions extends Partial<FailureTiming> {
  stores: ProjectStores
  requirementIds?: ReadonlySet<string>
  /** 每次调度时读取当前 Lead：运行时热替换后不能出现两个 driver。 */
  getLead(): GoalDriverLead | undefined
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** 便宜检查的周期：只看有没有新进展，不调用模型。 */
  pollMs?: number
  /** 一回合实际动作后的冷却。 */
  cooldownMs?: number
  /** 每小时最多多少个 Lead 推进回合；超过后持久安排到窗口滑出的时刻，不丢任务。0 表示不限制。 */
  maxTicksPerHour?: number
  onError?: (requirementId: string, error: unknown) => void
}

export interface GoalDriver {
  start(): void
  stop(): Promise<void>
  wake(requirementId?: string): void
  /** 立即跑一轮扫描（测试和人工唤醒用），不依赖定时器；默认等待本轮启动的推进回合结束。 */
  tick(options?: { wait?: boolean }): Promise<void>
  /** 等待所有在途推进回合结束；不启动新的回合。 */
  drain(): Promise<void>
}

/** 算做了事的动作，以及怎么跟人说。 */
const WORK_ACTIONS: Record<string, string> = {
  dispatch_task: '派了任务', start_run: '启动了流程', resume_run: '接着跑中断的运行', retry_run: '重跑了没跑成的步骤',
  cancel_run: '取消了运行', request_human: '提了一个待办', propose_workflow_change: '提了流程修改',
}

interface Wait { phase: GoalDrivePhase; reason: string; news?: GoalDriveNews }

/**
 * 常驻 Goal driver：只负责“什么时候值得叫一次 Lead”，不做模型调用本身。
 * 有新进展才叫（docs/design/49 §7），没有就停着，不按时间重复问。
 * 同一需求同一时刻只有一次有效调度（进程内 map + 跨进程租约），活租约/正在执行的任务不会被抢。
 *
 * 扫描只做便宜检查，不等待模型回合：一个 Goal 的慢回合不能阻塞项目里其他 Goal。
 * 每个需求的在途回合仍由 ticking 互斥；stop 后不再启动新回合，并等待在途回合收尾。
 */
export function createGoalDriver(options: GoalDriverOptions): GoalDriver {
  const { stores } = options
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((fn, ms) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return timer
  })
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const pollMs = options.pollMs ?? 5_000
  const cooldownMs = options.cooldownMs ?? 20_000
  const timing: FailureTiming = {
    failureBaseMs: options.failureBaseMs ?? 30_000, failureMaxMs: options.failureMaxMs ?? 15 * 60_000,
    circuitBaseMs: options.circuitBaseMs ?? 5 * 60_000, circuitMaxMs: options.circuitMaxMs ?? HOUR,
  }
  const maxTicksPerHour = options.maxTicksPerHour ?? 12

  let stopped = false
  let started = false
  let timer: unknown
  let wakeRequested = false
  let scanPromise: Promise<void> | undefined
  /** 每个需求当前的在途调度（含 Lead 回合）；同一需求不会并发两轮。 */
  const ticking = new Map<string, Promise<void>>()
  /** 事件唤醒：有新进展时不等冷却和退避（run.finished 不能被冷却吞掉）。 */
  const woken = new Set<string>()
  let wakeAll = false
  /** 唤醒代次：用于判断慢回合期间是否又来了唤醒，避免残留的全局唤醒造成扫描自循环。 */
  let wakeEpoch = 0

  const iso = (ms: number): Timestamp => new Date(ms).toISOString()
  const future = (at?: Timestamp): boolean => Boolean(at && Date.parse(at) > now())

  function scheduleNext(): void {
    if (stopped || !started) return
    if (timer !== undefined) { clearTimer(timer); timer = undefined }
    timer = setTimer(() => { timer = undefined; void scan() }, wakeRequested ? 0 : pollMs)
  }

  /** 写运行状态；人改过控制（暂停、恢复）就不覆盖。 */
  async function save(record: GoalDriveRecord, patch: GoalDrivePatch): Promise<GoalDriveRecord | undefined> {
    try { return await saveGoalDriveRuntime(stores, record.requirementId, patch, { controlVersion: record.version, enabled: record.enabled }) }
    catch (error) { options.onError?.(record.requirementId, error); return undefined }
  }

  /** 停在某个状态；和已经记下的一样就不写盘，扫描每几秒一次。 */
  async function hold(record: GoalDriveRecord, { phase, reason, news }: Wait): Promise<void> {
    if (record.phase === phase && record.reason === reason && !record.nextWakeAt) return
    await save(record, { phase, reason, nextWakeAt: undefined, ...(news && !record.news ? { news } : {}) })
  }

  /** 活的运行包括 workflow、临时 task 和 Lead 回合；中断/死亡租约不算在途，不能永停。 */
  async function liveRuns(runs: RunState[]): Promise<RunState[]> {
    const active: RunState[] = []
    for (const run of runs) if (run.status === 'running' && await runLiveness(stores, run.runId, run) === 'active') active.push(run)
    return active
  }

  /** 此刻在等什么；等到之前不叫 Lead。 */
  async function waitingOn(id: string, goal: RequirementGoalView, runs: RunState[]): Promise<Wait | undefined> {
    if (goal.legacy) return { phase: 'waiting', reason: '目标尚未建立，等待人工确认目标与验收标准' }
    if (goal.status === 'awaiting_acceptance') return { phase: 'waiting', reason: '全部必选验收已有证据，等待人工接受交付', news: { text: '有验收证据失效了' } }
    if (goal.status === 'blocked') return { phase: 'waiting', reason: `目标阻塞：${goal.blocker ?? '未说明'}` }
    const todos = await stores.attention.list({ requirementId: id })
    const pending = todos.find((item) => !item.answeredAt && item.kind !== 'assumption')
    if (pending) return { phase: 'waiting', reason: `等待人工处理：${pending.ask}` }
    // 人刚回答完，那次运行正要接着跑：等它起来，别抢在前面叫 Lead 又派一遍
    const resuming = runs.find((run) => run.status === 'waiting_human' && todos.some((item) => item.runId === run.runId && Date.parse(item.answeredAt!) > now() - RESUME_GRACE))
    if (resuming) return { phase: 'working', reason: `运行 ${resuming.runId} 正要接着跑` }
    if (await hasPendingRequirementProposal(stores, id)) return { phase: 'waiting', reason: '有依赖当前需求的提案等待人工批准' }
    const active = await liveRuns(runs)
    const work = active.find((run) => !isLeadRun(run))
    if (active.length) return { phase: 'working', reason: work ? `运行 ${work.runId} 正在执行，等待结果` : 'Lead 回合正在处理，等待其完成' }
    // 预算耗尽：最近一次真实运行还在等人处理预算，不能自动再派一轮；人回答后继续。
    const latest = runs.filter((run) => !isLeadRun(run) && run.status !== 'running')
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId)).at(-1)
    const exhausted = latest && (await stores.events.read(latest.runId, { types: ['budget.exhausted'] })).at(-1)
    if (exhausted && !(await stores.events.read(latest.runId, { types: ['human.answered'], afterSeq: exhausted.seq })).length)
      return { phase: 'waiting', reason: '运行预算已耗尽，等待人工决策', news: { text: '预算已经处理', byHuman: true } }
    return undefined
  }

  /**
   * 目标被接受后 driver 会停止；人随后改目标或证据失效时，只恢复“接受前明确开启过”的推进。
   * 人主动暂停/停止（autoResumeOnReopen=false）保持原样，普通编辑不能抹掉人的暂停。
   */
  async function maybeResume(requirement: Requirement, record: GoalDriveRecord): Promise<GoalDriveRecord | undefined> {
    if (record.phase !== 'stopped' || record.autoResumeOnReopen !== true) return record
    const goal = await readGoalView(stores, requirement)
    if (goal.status === 'accepted' || !await resumeGoalDriveIfIncomplete(stores, requirement.id)) return record
    return readGoalDrive(stores, requirement.id)
  }

  async function observe(record: GoalDriveRecord, goal: RequirementGoalView, runs: RunState[]): Promise<GoalDriveRecord> {
    const next = observeOutcomes(record, goal, runs, now())
    if (!next) return record
    return await save(record, { observation: next.observation, ...(next.progressed ? { rounds: 0 } : {}) }) ?? record
  }

  const running = (record: GoalDriveRecord) => record.enabled && record.phase !== 'paused' && record.phase !== 'stopped'

  /** 只有旧原因或原失败 Lead 节点证明是环境故障才迁移；未知/业务失败不能凭失败次数被改归因。 */
  async function migrateFailures(record: GoalDriveRecord, lead?: GoalDriverLead): Promise<GoalDriveRecord> {
    if (record.circuit || record.failures < GOAL_CIRCUIT_THRESHOLD) return record
    const original = record.lastRunId ? await stores.runs.get(record.lastRunId) : undefined
    const cause = original && isLeadRun(original) ? original.nodes.lead?.error ?? record.reason ?? '' : record.reason ?? ''
    const kind = harnessEnvFailure(cause) ?? HARNESS_FAILURE_KINDS.find((item) => cause.includes(item))
    if (!kind) return record
    const at = now(), cooldownMs = timing.circuitBaseMs
    const circuit: GoalDriveCircuit = {
      fingerprint: kind, kind, count: record.failures, openedAt: iso(at), retryAt: iso(at + cooldownMs), cooldownMs, probes: 0,
      ...(lead?.selectorIdentity ? { selector: lead.selectorIdentity() } : {}),
      ...(record.lastActionAt ? { lastFailureAt: record.lastActionAt } : {}),
    }
    return await save(record, {
      phase: 'error', nextWakeAt: iso(at + cooldownMs), circuit,
      reason: `之前连着 ${record.failures} 回合没跑成（${kind}），先停一阵再试`,
    }) ?? record
  }

  /** 该不该叫、现在能不能叫；返回要告诉 Lead 的新进展。 */
  async function due(record: GoalDriveRecord, goal: RequirementGoalView, runs: RunState[], probing: boolean, forced: boolean): Promise<GoalDriveNews | undefined> {
    const news = await goalNews(stores, record, goal, runs) ?? (record.failures > 0 ? { text: '上一回合没跑成，再试一次' } : undefined)
    if (record.phase === 'blocked' && !news?.byHuman) return undefined
    if (!news) {
      await hold(record, { phase: 'idle', reason: record.phase === 'idle' && record.reason ? record.reason : '没有新进展，先不叫 Lead' })
      return undefined
    }
    if (!news.byHuman && (record.rounds ?? 0) >= GOAL_ROUND_LIMIT) {
      await save(record, { phase: 'blocked', reason: `连着 ${record.rounds} 回合没有新的验收标准拿到证据，先停下等你看方向`, nextWakeAt: undefined })
      return undefined
    }
    if (!probing && !forced && future(record.nextWakeAt)) return undefined
    // 持久速率上限：从检查点推导，重启不重置；到窗口滑出时再唤醒，不丢任务。
    const recent = maxTicksPerHour > 0 ? (await listCheckpoints(stores, record.requirementId)).filter((row) => row.runKind === 'lead' && Date.parse(row.at) >= now() - HOUR) : []
    if (recent.length && recent.length >= maxTicksPerHour) {
      await save(record, { phase: 'waiting', reason: '推进频率已达每小时上限，冷却后继续', nextWakeAt: iso(Math.min(...recent.map((row) => Date.parse(row.at))) + HOUR) })
      return undefined
    }
    return news
  }

  async function consider(id: string): Promise<void> {
    const forced = woken.delete(id)
    let current = await readGoalDrive(stores, id)
    const requirement = current && await stores.workspaces.getRequirement(id)
    if (!current || !requirement) return
    if (requirement.status === 'archived') {
      if (current.enabled) await save(current, { enabled: false, phase: 'stopped', reason: '需求已归档，持续推进停止', nextWakeAt: undefined })
      return
    }
    current = await maybeResume(requirement, current)
    if (!current) return
    const goal = await readGoalView(stores, requirement)
    const runs = await stores.runs.list({ requirementId: id })
    let record = fulfilled(goal) ? await observe(current, goal, runs) : current
    if (!running(record)) return
    const lead = options.getLead()
    // 人工热替换 Lead 选择器（例如启用备用 harness）也是一次显式重配置：旧熔断指纹不再适用，立即重新评估。
    // 普通心跳/进程重启的选择器身份不变，不会走这里。
    if (record.circuit?.selector && lead?.selectorIdentity && lead.selectorIdentity() !== record.circuit.selector) {
      const saved = await save(record, { circuit: undefined, failures: 0, phase: 'scheduled', nextWakeAt: iso(now()),
        reason: 'Lead 换了执行器，马上再试', news: record.news ?? { text: 'Lead 换了执行器', byHuman: true } })
      if (!saved || !running(saved)) return
      record = saved
    }
    if (goal.status === 'accepted') return stopOnAccepted(record)
    if (!goal.legacy && !fulfilled(goal)) record = await observe(record, goal, runs)
    if (!running(record)) return
    const wait = await waitingOn(id, goal, runs)
    if (wait) return hold(record, wait)
    record = await migrateFailures(record, lead)
    if (!running(record)) return
    // 自动唤醒（包括失败 Lead 运行触发的 run.finished）不能绕过熔断窗口。
    const probing = Boolean(record.circuit?.openedAt && record.circuit.retryAt)
    if (probing && future(record.circuit!.retryAt)) return
    const news = await due(record, goal, runs, probing, forced)
    if (!news) return
    if (!lead) return hold(record, { phase: 'waiting', reason: 'Lead 运行时尚未就绪，等待重试' })
    await runRound(requirement, record, news, lead)
  }

  /** 开启状态下发现目标已被接受：记下这次明确授权，reopen/证据失效时只恢复它。 */
  async function stopOnAccepted(record: GoalDriveRecord, patch: GoalDrivePatch = {}): Promise<void> {
    await save(record, { ...patch, enabled: false, phase: 'stopped', reason: '目标已接受，持续推进停止', nextWakeAt: undefined, autoResumeOnReopen: true })
  }

  async function runRound(requirement: Requirement, expected: GoalDriveRecord, news: GoalDriveNews, lead: GoalDriverLead): Promise<void> {
    const { id } = requirement
    const lease = await acquireGoalDriveLease(stores, id)
    if (!lease.release) return hold(expected, { phase: 'working', reason: `另一个进程正在推进（pid ${lease.owner.pid ?? '未知'}）` })
    try {
      // 拿到租约后重读：等租约期间人可能已暂停，旧状态不能继续派活。
      const record = await readGoalDrive(stores, id)
      if (!record || !running(record) || record.version !== expected.version || stopped) return
      const circuit = record.circuit?.openedAt && record.circuit.retryAt ? record.circuit : undefined
      // 另一进程可能刚完成半开探测并延长冷却；租约后的持久状态才是调用依据。
      if (circuit && future(circuit.retryAt)) return
      const goal = await readGoalView(stores, requirement)
      const runs = await stores.runs.list({ requirementId: id })
      if (goal.status === 'accepted' || await waitingOn(id, goal, runs)) return
      const at = iso(now())
      const reason = circuit
        ? `执行器可能恢复了，先试一次。${news.text}`
        : `${news.text}。还差 ${goal.completion.total - goal.completion.met} 条必选验收标准，接着做下一步`
      const probe: GoalDrivePatch = circuit ? { circuit: { ...circuit, probes: (circuit.probes ?? 0) + 1 } } : {}
      const claimed = await save(record, { phase: 'working', reason, nextWakeAt: undefined, lease: { token: lease.token, at }, ...probe })
      if (claimed?.lease?.token !== lease.token || claimed.version !== record.version || !claimed.enabled || stopped) return
      let result: GoalDriverTickResult
      try {
        result = await lead.goalTick(id, { reason, drive: driveView(record), definitionHash: goalDefinitionHash(goal) })
      } catch (error) {
        await save(record, failurePatch(record, error, lead.selectorIdentity?.(), now(), timing))
        options.onError?.(id, error)
        return
      }
      if (result.skipped) {
        // 没有真正调用模型（队列内复查被拦下）：新进展还没告诉 Lead；半开探测也不算成功，不立刻重复。
        await save(record, { phase: 'waiting', reason: `本轮未执行：${result.skipped}`, nextWakeAt: iso(now() + pollMs), lease: undefined,
          ...(circuit ? { circuit: { ...circuit, probes: (circuit.probes ?? 0) + 1, retryAt: iso(now() + timing.circuitBaseMs), cooldownMs: timing.circuitBaseMs } } : {}) })
        return
      }
      const interrupted = runs.filter((run) => run.status === 'running' && !isLeadRun(run)).map((run) => run.runId)
      await settle(requirement, record, result, { seen: { at, ...(interrupted.length ? { interrupted } : {}) }, rounds: (news.byHuman ? 0 : record.rounds ?? 0) + 1 })
    } finally {
      await lease.release()
    }
  }

  /** 一回合跑完：按真实状态决定接着等什么。目标可能被接受/阻塞，人可能刚暂停，运行也可能已经启动。 */
  async function settle(requirement: Requirement, record: GoalDriveRecord, result: GoalDriverTickResult, counted: GoalDrivePatch): Promise<void> {
    const tried = result.results.filter((item) => item.action in WORK_ACTIONS)
    const acted = tried.filter((item) => item.ok).map((item) => WORK_ACTIONS[item.action])
    const did = result.results.map((item) => `${item.action}${item.ok ? '' : '(失败)'}`).join('、') || '纯回复'
    const done: GoalDrivePatch = { ...counted, news: undefined, failures: 0, circuit: undefined, lease: undefined, nextWakeAt: undefined,
      stagnant: acted.length ? 0 : record.stagnant + 1, lastAction: did, lastActionAt: iso(now()), ...(result.run ? { lastRunId: result.run.runId } : {}) }
    const goal = await readGoalView(stores, requirement)
    if (goal.status === 'accepted') return stopOnAccepted(record, done)
    const wait = await waitingOn(requirement.id, goal, await stores.runs.list({ requirementId: requirement.id }))
    await save(record, { ...done, ...(wait ?? (acted.length
      ? { phase: 'scheduled', reason: `Lead ${[...new Set(acted)].join('、')}，等结果出来再继续`, nextWakeAt: iso(now() + cooldownMs) }
      : { phase: 'idle', reason: tried.length ? `Lead 上一回合没做成：${tried[0]!.message.slice(0, 200)}` : 'Lead 上一回合只回了话，没有下一步动作' })) })
  }

  function launch(id: string): void {
    if (stopped || ticking.has(id)) return
    const epoch = wakeEpoch
    const job = consider(id)
      .catch((error: unknown) => { options.onError?.(id, error) })
      .finally(() => {
        ticking.delete(id)
        // 慢回合期间到达的唤醒不能被吞掉：回合结束后补一次便宜扫描。
        // 用代次而不是残留的 woken 集合判断，避免熔断窗口里未消费的全局唤醒导致自循环。
        if (!stopped && wakeEpoch !== epoch) { wakeRequested = false; void scan() }
      })
    ticking.set(id, job)
  }

  async function doScan(): Promise<void> {
    do {
      wakeRequested = false
      const ids = (await goalDriveIds(stores)).filter((id) => !options.requirementIds || options.requirementIds.has(id))
      if (wakeAll) { wakeAll = false; for (const id of ids) woken.add(id) }
      for (const id of ids) {
        if (stopped) break
        launch(id)
      }
      // 不 await ticking：一个 Goal 的慢模型回合不能阻塞项目里其他 Goal 的扫描。
    } while (!stopped && wakeRequested)
    scheduleNext()
  }

  function scan(): Promise<void> {
    if (scanPromise) { wakeRequested = true; return scanPromise }
    scanPromise = doScan().finally(() => { scanPromise = undefined })
    return scanPromise
  }

  async function drain(): Promise<void> {
    for (;;) {
      if (scanPromise) await scanPromise.catch(() => undefined)
      if (ticking.size) { await Promise.allSettled([...ticking.values()]); continue }
      if (!stopped && wakeRequested) { await scan(); continue }
      break
    }
  }

  return {
    start() {
      if (started) return
      started = true
      stopped = false
      void scan()
    },
    async stop() {
      stopped = true
      wakeRequested = false
      if (timer !== undefined) { clearTimer(timer); timer = undefined }
      await scanPromise?.catch(() => undefined)
      // 关闭等待当前回合收尾，但不再启动新回合。
      while (ticking.size) await Promise.allSettled([...ticking.values()])
    },
    wake(requirementId?: string) {
      if (stopped || !started) return
      if (options.requirementIds && (options.requirementIds.size === 0 || requirementId !== undefined && !options.requirementIds.has(requirementId))) return
      wakeEpoch += 1
      if (requirementId === undefined) wakeAll = true
      else woken.add(requirementId)
      wakeRequested = true
      if (timer !== undefined) { clearTimer(timer); timer = undefined }
      timer = setTimer(() => { timer = undefined; void scan() }, 0)
    },
    async tick(options_ = {}) {
      started = true
      stopped = false
      await scan()
      if (options_.wait !== false) await drain()
      // 定时器只用于常驻；测试直接 tick 时不让未 unref 的定时器拖住进程。
      if (timer !== undefined) { clearTimer(timer); timer = undefined }
    },
    async drain() {
      await drain()
    },
  }
}
