import { readdir } from 'node:fs/promises'
import type { ProjectStores } from '../interfaces.js'
import { isEnoent } from '../store/fs-utils.js'
import { runLiveness } from '../engine/lease.js'
import { harnessEnvFailure } from '../engine/harness-failure.js'
import { formatResetAt, MAX_RESET_WAIT_MS, resetGraceMs } from '../engine/retry-at.js'
import { hasPendingRequirementProposal } from '../steward/proposal-guard.js'
import { goalsDir, listCheckpoints } from './store.js'
import { goalDefinitionHash, readGoalView, resumeGoalDriveIfIncomplete } from './service.js'
import {
  acquireGoalDriveLease, driveView, goalProofIdentity, readGoalDrive, saveGoalDriveRuntime,
  type GoalDriveCircuit, type GoalDriveObservation, type GoalDrivePatch, type GoalDrivePhase, type GoalDriveRecord, type GoalDriveView,
} from './drive.js'
import { LeadTurnError } from '../lead/contracts.js'
import type { Requirement, RunState, Timestamp } from '../types.js'
import type { RequirementGoalView } from './types.js'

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

/** 连续同类环境失败达到该次数后打开熔断。 */
export const GOAL_CIRCUIT_THRESHOLD = 3
/** 连续成功完成但没有必选验收项闭环的工作运行达到该次数后提示长期停滞。 */
export const GOAL_OBSERVATION_THRESHOLD = 6
const SETTLED = new Set(['succeeded', 'failed', 'cancelled'])
const OBSERVED_LIMIT = 100
const fulfilled = (goal: RequirementGoalView): boolean => goal.completion.total > 0 && goal.completion.met === goal.completion.total

export interface GoalDriverOptions {
  stores: ProjectStores
  requirementIds?: ReadonlySet<string>
  /** 每次调度时读取当前 Lead：运行时热替换后不能出现两个 driver。 */
  getLead(): GoalDriverLead | undefined
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** 空闲/等待时的便宜检查周期；等待人工、审批、runtime 也必须定期复查。 */
  pollMs?: number
  /** 一回合实际动作后的冷却。 */
  cooldownMs?: number
  waitMs?: number
  activePollMs?: number
  failureBaseMs?: number
  failureMaxMs?: number
  /** 环境故障熔断的首次冷却；半开探测再失败时翻倍，直到 circuitMaxMs。 */
  circuitBaseMs?: number
  circuitMaxMs?: number
  stagnantBaseMs?: number
  stagnantMaxMs?: number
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

const WORK_ACTIONS = new Set(['dispatch_task', 'start_run', 'resume_run', 'retry_run', 'cancel_run', 'request_human', 'propose_workflow_change'])
const ACTIVE = ['running'] as const
/** Lead 回合自身不是“在途工作”，但它和 workflow/task 一样占着需求：活的 Lead 回合也不应重复协调。 */
const isLeadRun = (run: RunState): boolean => run.workflowId === 'lead'
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value))

/**
 * 常驻 Goal driver：只负责“什么时候值得叫一次 Lead”，不做模型调用本身。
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
  const waitMs = options.waitMs ?? 30_000
  const activePollMs = options.activePollMs ?? 10_000
  const failureBaseMs = options.failureBaseMs ?? 30_000
  const failureMaxMs = options.failureMaxMs ?? 15 * 60_000
  const circuitBaseMs = options.circuitBaseMs ?? 5 * 60_000
  const circuitMaxMs = options.circuitMaxMs ?? 60 * 60_000
  const stagnantBaseMs = options.stagnantBaseMs ?? 60_000
  const stagnantMaxMs = options.stagnantMaxMs ?? 15 * 60_000
  const maxTicksPerHour = options.maxTicksPerHour ?? 12

  let stopped = false
  let started = false
  let timer: unknown
  let wakeRequested = false
  let scanPromise: Promise<void> | undefined
  /** 每个需求当前的在途调度（含 Lead 回合）；同一需求不会并发两轮。 */
  const ticking = new Map<string, Promise<void>>()
  /** 事件唤醒：即使 nextWakeAt 还没到也要做一次便宜复查（run.finished 不能被冷却吞掉）。 */
  const woken = new Set<string>()
  /** 唤醒代次：用于判断慢回合期间是否又来了唤醒，避免残留的全局唤醒造成扫描自循环。 */
  let wakeEpoch = 0

  const iso = (ms: number): Timestamp => new Date(ms).toISOString()

  async function driveIds(): Promise<string[]> {
    if (options.requirementIds?.size === 0) return []
    try {
      const entries = await readdir(goalsDir(stores), { withFileTypes: true })
      return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.drive.json')).map((entry) => entry.name.slice(0, -'.drive.json'.length))
        .filter((id) => !options.requirementIds || options.requirementIds.has(id))
    } catch (error) {
      if (isEnoent(error)) return []
      throw error
    }
  }

  function scheduleNext(): void {
    if (stopped || !started) return
    if (timer !== undefined) { clearTimer(timer); timer = undefined }
    timer = setTimer(() => { timer = undefined; void scan() }, nextDelay())
  }

  function nextDelay(): number {
    if (wakeRequested) return 0
    // 不知道 nextWakeAt 时也要按 pollMs 复查：等待人工 / 审批 / runtime 解除不能永远不再看。
    return pollMs
  }

  async function saveState(id: string, patch: Parameters<typeof saveGoalDriveRuntime>[2], guard: Parameters<typeof saveGoalDriveRuntime>[3]): Promise<GoalDriveRecord | undefined> {
    try { return await saveGoalDriveRuntime(stores, id, patch, guard) }
    catch (error) { options.onError?.(id, error); return undefined }
  }

  async function waiting(id: string, controlVersion: number, phase: GoalDrivePhase, reason: string, until: number, extra: GoalDrivePatch = {}): Promise<void> {
    await saveState(id, { phase, reason, nextWakeAt: iso(until), ...extra }, { controlVersion, enabled: true })
  }

  /** 活的运行包括 workflow、临时 task 和 Lead 回合；中断/死亡租约不算在途，不能永停。 */
  async function liveRuns(requirementId: string): Promise<RunState[]> {
    const active: RunState[] = []
    for (const run of await stores.runs.list({ requirementId })) {
      if (!ACTIVE.includes(run.status as typeof ACTIVE[number])) continue
      if (await runLiveness(stores, run.runId, run) === 'active') active.push(run)
    }
    return active
  }

  /**
   * 目标被接受后 driver 会停止；人随后改目标或证据失效时，只恢复“接受前明确开启过”的推进。
   * 人主动暂停/停止（autoResumeOnReopen=false）保持原样，普通编辑不能抹掉人的暂停。
   */
  async function maybeResume(id: string, requirement: Requirement, record: GoalDriveRecord): Promise<GoalDriveRecord | undefined> {
    if (record.phase !== 'stopped' || record.autoResumeOnReopen !== true) return record
    const goal = await readGoalView(stores, requirement)
    if (goal.status === 'accepted') return record
    if (!await resumeGoalDriveIfIncomplete(stores, id)) return record
    return readGoalDrive(stores, id)
  }

  /**
   * 长期停滞观测：只看已结算的非 Lead 工作运行和真实必选验收完成集合。
   * 派发成功属于 WORK_ACTIONS，不在这里清零；只有验收项真实推进或目标定义变化才重置计数。
   */
  async function observeOutcomes(id: string, record: GoalDriveRecord, goal: RequirementGoalView): Promise<GoalDriveRecord> {
    const runs = await stores.runs.list({ requirementId: id })
    // 只观察最近结算窗口；observed 的上限与候选窗口一致，淘汰的历史 ID 不会下一轮重新入选。
    // 按结算时刻而非启动时刻排序，使长期在途的旧运行完成后仍能进入窗口。
    const settled = runs.filter((run) => !isLeadRun(run) && SETTLED.has(run.status))
      .sort((a, b) => (a.endedAt ?? a.startedAt).localeCompare(b.endedAt ?? b.startedAt) || a.runId.localeCompare(b.runId))
      .slice(-OBSERVED_LIMIT)
    const metCriteria = goal.criteria.filter((criterion) => criterion.required && criterion.status === 'met' && criterion.evidence.length > 0)
    const metRequired = metCriteria.map((criterion) => criterion.id).sort()
    const criteriaFingerprint = metRequired.join('|')
    const goalHash = goalDefinitionHash(goal)
    const prev = record.observation
    const observation: GoalDriveObservation = prev
      ? { ...prev, observed: [...(prev.observed ?? [])], metRequired: [...(prev.metRequired ?? [])] }
      : { observed: [], completedWorkRuns: 0, criteriaFingerprint, metRequired, closedRequired: metRequired, goalHash }
    const closed = new Set(prev?.closedRequired ?? prev?.metRequired ?? metRequired)
    const proofId = goalProofIdentity
    const checked = (criterion: RequirementGoalView['criteria'][number]) => criterion.evidence.map(proofId)
      .filter((identity) => record.checkedProofs?.[criterion.id]?.includes(identity))
    const proofs: Record<string, string[]> = Object.fromEntries(Object.entries(prev?.verifiedProofs ?? {}).map(([id, values]) => [id, [...values]]))
    // 旧 sidecar 只有关闭集合：保守记录已有身份，避免升级把同证据恢复当成新进展。
    if (!prev?.verifiedProofs) for (const criterion of goal.criteria) {
      if (closed.has(criterion.id)) proofs[criterion.id] = criterion.evidence.map(proofId)
    }
    let changed = !prev
    let verifiedProgress = false
    if (prev && prev.goalHash !== goalHash) {
      observation.completedWorkRuns = 0
      observation.resetReason = '目标定义已变化，重新统计长期停滞'
      observation.diagnostic = undefined
      closed.clear()
      verifiedProgress = true
      for (const id of Object.keys(proofs)) delete proofs[id]
      changed = true
    } else if (prev && metCriteria.some((criterion) => !closed.has(criterion.id)
      || checked(criterion).some((identity) => !proofs[criterion.id]?.includes(identity)))) {
      observation.completedWorkRuns = 0
      observation.resetReason = '新的必选验收已验证关闭或登记新精确证据，重新统计长期停滞'
      observation.diagnostic = undefined
      verifiedProgress = true
      changed = true
    }
    if (prev?.criteriaFingerprint !== criteriaFingerprint || !prev?.closedRequired || !prev?.verifiedProofs) changed = true
    for (const criterion of metCriteria) proofs[criterion.id] = [...new Set([...(proofs[criterion.id] ?? []), ...checked(criterion)])].sort()
    observation.verifiedProofs = proofs
    for (const criterion of metRequired) closed.add(criterion)
    observation.closedRequired = [...closed].sort()
    observation.metRequired = metRequired
    observation.criteriaFingerprint = criteriaFingerprint
    observation.goalHash = goalHash
    const eligible = new Set(settled.map((run) => run.runId))
    observation.observed = observation.observed.filter((runId) => eligible.has(runId))
    const seen = new Set(observation.observed)
    for (const run of settled) {
      if (seen.has(run.runId)) continue
      seen.add(run.runId)
      observation.observed.push(run.runId)
      observation.lastRunId = run.runId
      observation.lastObservedAt = iso(now())
      // 只有成功完成的运行算“完成了工作”；失败/取消只记为已观测，不增加停滞计数。
      if (run.status === 'succeeded') observation.completedWorkRuns += 1
      changed = true
    }
    if (observation.observed.length > OBSERVED_LIMIT) observation.observed = observation.observed.slice(-OBSERVED_LIMIT)
    // 所有必选项已满足（包括重新验证恢复）：历史工作不能制造与 100%/待接受并列的停滞。
    if ((fulfilled(goal) || verifiedProgress) && observation.completedWorkRuns !== 0) {
      observation.completedWorkRuns = 0
      if (fulfilled(goal)) observation.resetReason = '全部必选验收已有有效证据，清除长期停滞'
      changed = true
    }
    const diagnostic = observation.completedWorkRuns >= GOAL_OBSERVATION_THRESHOLD
      ? `已连续 ${observation.completedWorkRuns} 个成功完成的工作运行，但没有新的必选验收项闭环。请先核对现有产物、运行证据和未满足项，优先补齐已接近完成的验收；不要仅重复派发同类任务，也不要把部分研究当成无效。`
      : undefined
    if (observation.diagnostic !== diagnostic) {
      observation.diagnostic = diagnostic
      changed = true
    }
    if (!changed) return record
    const saved = await saveState(id, { observation }, { controlVersion: record.version, enabled: record.enabled })
    return saved ?? record
  }

  async function consider(id: string): Promise<void> {
    let record = await readGoalDrive(stores, id)
    if (!record) return
    const requirement = await stores.workspaces.getRequirement(id)
    if (!requirement) return
    if (requirement.status === 'archived') {
      if (record.enabled) await saveState(id, { enabled: false, phase: 'stopped', reason: '需求已归档，持续推进停止', nextWakeAt: undefined }, { controlVersion: record.version, enabled: true })
      return
    }
    record = await maybeResume(id, requirement, record)
    if (!record) return
    const goal = await readGoalView(stores, requirement)
    if (fulfilled(goal)) record = await observeOutcomes(id, record, goal)
    if (!record.enabled) return
    if (record.phase === 'paused' || record.phase === 'stopped') return
    const lead = options.getLead()
    // 人工热替换 Lead 选择器（例如启用备用 harness）也是一次显式重配置：旧熔断指纹不再适用，立即重新评估。
    // 普通心跳/进程重启的选择器身份不变，不会走这里。
    if (record.circuit?.selector && lead?.selectorIdentity && lead.selectorIdentity() !== record.circuit.selector) {
      const saved = await saveState(id, {
        circuit: undefined, failures: 0, phase: 'scheduled',
        reason: '检测到 Lead 选择器已重配置，清除旧熔断并重新评估', nextWakeAt: iso(now()),
      }, { controlVersion: record.version, enabled: true })
      if (!saved) return
      record = saved
      if (!record.enabled || record.phase === 'paused' || record.phase === 'stopped') return
    }
    if (goal.legacy) {
      await waiting(id, record.version, 'waiting', '目标尚未建立，等待人工确认目标与验收标准', now() + waitMs)
      return
    }
    if (goal.status === 'accepted') {
      // 开启状态下发现目标已被接受：记下这次明确授权，reopen/证据失效时只恢复它。
      await saveState(id, { enabled: false, phase: 'stopped', reason: '目标已接受，持续推进停止', nextWakeAt: undefined, autoResumeOnReopen: true }, { controlVersion: record.version, enabled: true })
      return
    }
    if (!fulfilled(goal)) record = await observeOutcomes(id, record, goal)
    if (!record.enabled || record.phase === 'paused' || record.phase === 'stopped') return
    if (goal.status === 'awaiting_acceptance') {
      await waiting(id, record.version, 'waiting', '全部必选验收已有证据，等待人工接受交付', now() + waitMs)
      return
    }
    if (goal.status === 'blocked') {
      await waiting(id, record.version, 'waiting', `目标阻塞：${goal.blocker ?? '未说明'}`, now() + waitMs)
      return
    }
    const pending = (await stores.attention.list({ pending: true, requirementId: id })).filter((item) => item.kind !== 'assumption')
    if (pending.length) {
      await waiting(id, record.version, 'waiting', `等待人工处理：${pending[0]!.ask}`, now() + waitMs)
      return
    }
    if (await hasPendingRequirementProposal(stores, id)) {
      await waiting(id, record.version, 'waiting', '有依赖当前需求的提案等待人工批准', now() + waitMs)
      return
    }
    const active = await liveRuns(id)
    if (active.length) {
      const work = active.find((run) => !isLeadRun(run)) ?? active[0]!
      const label = isLeadRun(work) ? 'Lead 回合正在处理，等待其完成' : `运行 ${work.runId} 正在执行，等待结果`
      await saveState(id, { phase: 'working', reason: label, nextWakeAt: iso(now() + activePollMs) }, { controlVersion: record.version, enabled: true })
      return
    }
    // 有效预算耗尽：最近一次真实运行还在等人处理预算，不能自动再派一轮；人回答后继续。
    const runs = await stores.runs.list({ requirementId: id })
    const latestRun = runs.filter((run) => !isLeadRun(run) && run.status !== 'running')
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId)).at(-1)
    if (latestRun) {
      const exhausted = await stores.events.read(latestRun.runId, { types: ['budget.exhausted'] })
      if (exhausted.length) {
        const answered = await stores.events.read(latestRun.runId, { types: ['human.answered'] })
        if (!answered.some((event) => event.seq > exhausted.at(-1)!.seq)) {
          await waiting(id, record.version, 'waiting', '运行预算已耗尽，等待人工决策', now() + waitMs)
          return
        }
      }
    }
    // 只有旧原因或原失败 Lead 节点证明是环境故障才迁移；未知/业务失败不能凭失败次数被改归因。
    if (!record.circuit && record.failures >= GOAL_CIRCUIT_THRESHOLD) {
      const original = record.lastRunId ? await stores.runs.get(record.lastRunId) : undefined
      const cause = original?.workflowId === 'lead' ? original.nodes.lead?.error ?? record.reason ?? '' : record.reason ?? ''
      const legacyKind = harnessEnvFailure(cause) ?? ['服务暂不可用', '调用超时', '登录或认证失败', '额度用完或被限流', '进程启动失败'].find((kind) => cause.includes(kind))
      if (legacyKind) {
        const at = now()
        const legacy: GoalDriveCircuit = {
          fingerprint: legacyKind, kind: legacyKind, count: record.failures,
          openedAt: iso(at), retryAt: iso(at + circuitBaseMs), cooldownMs: circuitBaseMs, probes: 0,
          ...(lead?.selectorIdentity ? { selector: lead.selectorIdentity() } : {}),
          ...(record.lastActionAt ? { lastFailureAt: record.lastActionAt } : {}),
        }
        const saved = await saveState(id, {
          phase: 'error',
          reason: `检测到 ${record.failures} 次历史连续失败，先熔断 ${Math.round(circuitBaseMs / 60_000)} 分钟；冷却后只做一次半开探测，避免继续放大失败`,
          nextWakeAt: iso(at + circuitBaseMs), circuit: legacy,
        }, { controlVersion: record.version, enabled: true })
        if (saved) record = saved
        if (!record.enabled || record.phase === 'paused' || record.phase === 'stopped') return
      }
    }
    let probing = false
    if (record.circuit?.openedAt && record.circuit.retryAt) {
      // 自动唤醒（包括失败 Lead 运行触发的 run.finished）不能绕过熔断窗口。
      woken.delete(id)
      if (Date.parse(record.circuit.retryAt) > now()) return
      probing = true
    }
    const forced = woken.delete(id) || woken.delete('*')
    if (!probing && !forced && record.nextWakeAt && Date.parse(record.nextWakeAt) > now()) return

    // 持久速率上限：从检查点推导，重启不重置；到窗口滑出时再唤醒，不丢任务。
    if (maxTicksPerHour > 0) {
      const cutoff = now() - 3_600_000
      const recent = (await listCheckpoints(stores, id)).filter((row) => row.runKind === 'lead' && Date.parse(row.at) >= cutoff)
      if (recent.length >= maxTicksPerHour) {
        const earliest = Math.min(...recent.map((row) => Date.parse(row.at)))
        await waiting(id, record.version, 'waiting', '推进频率已达每小时上限，冷却后继续', earliest + 3_600_000)
        return
      }
    }

    if (!lead) {
      await waiting(id, record.version, 'waiting', 'Lead 运行时尚未就绪，等待重试', now() + waitMs)
      return
    }

    const expectedControlVersion = record.version
    const lease = await acquireGoalDriveLease(stores, id)
    if (!lease.release) {
      await saveState(id, { phase: 'working', reason: `另一个进程正在推进（pid ${lease.owner.pid ?? '未知'}）`, nextWakeAt: iso(now() + activePollMs) }, { controlVersion: record.version, enabled: true })
      return
    }
    try {
      // 拿到租约后重读：等租约期间人可能已暂停，旧状态不能继续派活。
      record = await readGoalDrive(stores, id)
      if (!record?.enabled || record.phase === 'paused' || record.phase === 'stopped') return
      if (record.version !== expectedControlVersion) return
      if (stopped) return
      const controlVersion = record.version
      // 另一进程可能刚完成半开探测并延长冷却；租约后的持久状态才是调用依据。
      if (record.circuit?.openedAt && record.circuit.retryAt && Date.parse(record.circuit.retryAt) > now()) return
      const freshGoal = await readGoalView(stores, requirement)
      if (freshGoal.status === 'accepted' || freshGoal.status === 'awaiting_acceptance' || freshGoal.status === 'blocked') return
      if ((await liveRuns(id)).length || await hasPendingRequirementProposal(stores, id)
        || (await stores.attention.list({ pending: true, requirementId: id })).some((item) => item.kind !== 'assumption')) return
      // 重读后重新判断半开探测：人可能已恢复（circuit 已清）或暂停（上面已返回）。
      probing = Boolean(record.circuit?.openedAt && record.circuit.retryAt && Date.parse(record.circuit.retryAt) <= now())
      const interrupted = runs.find((run) => run.status === 'running')
      const baseReason = interrupted
        ? `检测到中断的运行 ${interrupted.runId}；核对目标、旧产物和未满足项后继续或重试`
        : `目标尚未完成（${goal.completion.met}/${goal.completion.total} 项必选验收）；核对已有产物并执行下一步实际动作`
      const reason = probing
        ? `环境故障熔断冷却结束，通过 fallback 链做一次半开探测（第 ${(record.circuit?.probes ?? 0) + 1} 次）`
        : baseReason
      const probePatch: GoalDrivePatch = probing && record.circuit
        ? { circuit: { ...record.circuit, probes: (record.circuit.probes ?? 0) + 1 } }
        : {}
      const claimed = await saveState(id, { phase: 'working', reason, nextWakeAt: iso(now() + activePollMs), lease: { token: lease.token, at: iso(now()) }, ...probePatch }, { controlVersion, enabled: true })
      if (claimed?.lease?.token !== lease.token || claimed.version !== controlVersion || !claimed.enabled || stopped) return
      let result: GoalDriverTickResult
      try {
        result = await lead.goalTick(id, { reason, drive: driveView(record), definitionHash: goalDefinitionHash(freshGoal) })
      } catch (error) {
        const failures = (record.failures ?? 0) + 1
        const cause = error instanceof Error ? error.message : String(error)
        const envKind = error instanceof LeadTurnError ? error.envKind : undefined
        const at = now()
        if (!envKind) {
          // 业务失败不是环境故障：清掉同类环境失败连续计数，但保留原有失败退避。
          const delay = clamp(failureBaseMs * 2 ** (failures - 1), failureBaseMs, failureMaxMs)
          await saveState(id, {
            phase: 'error', reason: `推进回合失败：${cause.slice(0, 200)}`,
            failures, nextWakeAt: iso(at + delay), lease: undefined,
            // 零计数标记：明确这是业务失败，不是“旧记录没有熔断字段”，避免被迁移逻辑误当历史环境故障。
            circuit: { fingerprint: 'business', kind: '业务失败', count: 0 },
          }, { controlVersion, enabled: true })
          options.onError?.(id, error)
          return
        }
        const previous = record.circuit
        const same = previous?.fingerprint === envKind
        const count = same ? (previous?.count ?? 0) + 1 : 1
        const selector = lead.selectorIdentity?.()
        const selectorPatch = selector ? { selector } : {}
        const resetAt = error instanceof LeadTurnError ? error.retryAt : undefined
        if (resetAt !== undefined && resetAt > at) {
          // 厂商给了恢复时间：直接熔断到那个时刻，不用连撞 3 次；到点半开探测一次，成功就续跑。
          const retryAt = Math.min(at + MAX_RESET_WAIT_MS, resetAt + resetGraceMs(resetAt - at))
          await saveState(id, {
            phase: 'error',
            reason: `${envKind}，预计 ${formatResetAt(resetAt)}；到点自动续跑，期间不调用 Lead`,
            failures, nextWakeAt: iso(retryAt), lease: undefined,
            circuit: { ...(same && previous ? previous : {}), fingerprint: envKind, kind: envKind, count,
              lastFailureAt: iso(at), lastCause: cause.slice(0, 300), ...selectorPatch,
              openedAt: iso(at), retryAt: iso(retryAt), cooldownMs: retryAt - at, probes: previous?.openedAt ? (previous.probes ?? 0) + 1 : 0 },
          }, { controlVersion, enabled: true })
          options.onError?.(id, error)
          return
        }
        if (previous?.openedAt && previous.retryAt) {
          // 半开探测仍失败：冷却翻倍，继续熔断；不重复调用，也不刷群消息。
          const cooldownMs = Math.min((previous.cooldownMs ?? circuitBaseMs) * 2, circuitMaxMs)
          const retryAt = at + cooldownMs
          await saveState(id, {
            phase: 'error',
            reason: `半开探测仍失败（${envKind}）：${cause.slice(0, 160)}；熔断继续，冷却延长至 ${iso(retryAt)}，期间不再自动调用 Lead`,
            failures, nextWakeAt: iso(retryAt), lease: undefined,
            circuit: { ...previous, fingerprint: envKind, kind: envKind, count, probes: (previous.probes ?? 0) + 1,
              lastFailureAt: iso(at), lastCause: cause.slice(0, 300), ...selectorPatch, cooldownMs, retryAt: iso(retryAt) },
          }, { controlVersion, enabled: true })
          options.onError?.(id, error)
          return
        }
        if (count >= GOAL_CIRCUIT_THRESHOLD) {
          const retryAt = at + circuitBaseMs
          await saveState(id, {
            phase: 'error',
            reason: `连续 ${count} 次环境故障（${envKind}）：${cause.slice(0, 160)}；已熔断至 ${iso(retryAt)}，期间不再自动调用 Lead，冷却后只做一次半开探测`,
            failures, nextWakeAt: iso(retryAt), lease: undefined,
            circuit: { fingerprint: envKind, kind: envKind, count, lastFailureAt: iso(at), lastCause: cause.slice(0, 300),
              ...selectorPatch, openedAt: iso(at), retryAt: iso(retryAt), cooldownMs: circuitBaseMs, probes: 0 },
          }, { controlVersion, enabled: true })
          options.onError?.(id, error)
          return
        }
        const delay = clamp(failureBaseMs * 2 ** (failures - 1), failureBaseMs, failureMaxMs)
        await saveState(id, {
          phase: 'error',
          reason: `推进回合失败（${envKind}）：${cause.slice(0, 160)}；连续 ${count} 次后熔断`,
          failures, nextWakeAt: iso(at + delay), lease: undefined,
          circuit: { ...(same && previous ? previous : {}), fingerprint: envKind, kind: envKind, count,
            lastFailureAt: iso(at), lastCause: cause.slice(0, 300), ...selectorPatch },
        }, { controlVersion, enabled: true })
        options.onError?.(id, error)
        return
      }
      const actions = result.results.filter((item) => item.ok && WORK_ACTIONS.has(item.action))
      const actionText = result.results.length ? result.results.map((item) => `${item.action}${item.ok ? '' : '(失败)'}`).join('、') : result.skipped ? `未执行：${result.skipped}` : '纯回复'
      const lastRunId = result.run?.runId
      const runPatch = lastRunId ? { lastRunId } : {}
      // 回合结束后重新读真实状态：目标可能被接受/阻塞，人可能刚暂停，运行也可能已经启动。
      const after = await readGoalDrive(stores, id)
      if (!after?.enabled || after.version !== controlVersion) return
      const goalAfter = await readGoalView(stores, requirement)
      if (goalAfter.status === 'accepted') {
        await saveState(id, { enabled: false, phase: 'stopped', reason: '目标已接受，持续推进停止', nextWakeAt: undefined, autoResumeOnReopen: true,
          failures: 0, circuit: undefined, lastAction: actionText, lastActionAt: iso(now()), ...runPatch, lease: undefined }, { controlVersion, enabled: true })
        return
      }
      if (goalAfter.status === 'blocked') {
        await waiting(id, controlVersion, 'waiting', `目标阻塞：${goalAfter.blocker ?? '未说明'}`, now() + waitMs, { failures: 0, circuit: undefined })
        return
      }
      if (goalAfter.status === 'awaiting_acceptance') {
        await waiting(id, controlVersion, 'waiting', '全部必选验收已有证据，等待人工接受交付', now() + waitMs, { failures: 0, circuit: undefined })
        return
      }
      const pendingAfter = (await stores.attention.list({ pending: true, requirementId: id })).filter((item) => item.kind !== 'assumption')
      if (pendingAfter.length) {
        await saveState(id, { phase: 'waiting', reason: `等待人工处理：${pendingAfter[0]!.ask}`, nextWakeAt: iso(now() + waitMs), failures: 0, circuit: undefined, lastAction: actionText, lastActionAt: iso(now()), ...runPatch, lease: undefined }, { controlVersion, enabled: true })
        return
      }
      const runningAfter = await liveRuns(id)
      if (runningAfter.length) {
        const work = runningAfter.find((run) => !isLeadRun(run)) ?? runningAfter[0]!
        await saveState(id, { phase: 'working', reason: isLeadRun(work) ? 'Lead 回合正在处理，等待其完成' : `已启动运行 ${work.runId}，等待结果`, nextWakeAt: iso(now() + activePollMs), failures: 0, circuit: undefined, lastAction: actionText, lastActionAt: iso(now()), ...runPatch, lease: undefined }, { controlVersion, enabled: true })
        return
      }
      if (result.skipped) {
        // 半开探测没有真正调用模型（队列内复查被拦下）：不算成功，也不立刻重复探测。
        const skippedCircuit = probing && record.circuit
          ? { ...record.circuit, probes: (record.circuit.probes ?? 0) + 1, retryAt: iso(now() + circuitBaseMs), cooldownMs: circuitBaseMs }
          : undefined
        await saveState(id, { phase: 'waiting', reason: `本轮未执行：${result.skipped}`, nextWakeAt: iso(now() + pollMs), failures: 0,
          ...(skippedCircuit ? { circuit: skippedCircuit } : {}), lastAction: actionText, lastActionAt: iso(now()), lease: undefined }, { controlVersion, enabled: true })
        return
      }
      if (actions.length) {
        await saveState(id, { phase: 'scheduled', reason: `已执行 ${actions.map((item) => item.action).join('、')}，等待结果后继续`, nextWakeAt: iso(now() + cooldownMs), failures: 0, stagnant: 0, circuit: undefined, lastAction: actionText, lastActionAt: iso(now()), ...runPatch, lease: undefined }, { controlVersion, enabled: true })
        return
      }
      // 纯回复 / 只更新备忘不算推进：明确退避后再唤醒，不能把“回复过了”当结束。
      const stagnant = (after.stagnant ?? 0) + 1
      const delay = clamp(stagnantBaseMs * 2 ** (stagnant - 1), stagnantBaseMs, stagnantMaxMs)
      await saveState(id, {
        phase: 'scheduled',
        reason: `上一回合没有实际动作（${actionText}），将继续推进；连续 ${stagnant} 次后按退避重试`,
        nextWakeAt: iso(now() + delay), failures: 0, stagnant, circuit: undefined, lastAction: actionText, lastActionAt: iso(now()), ...runPatch, lease: undefined,
      }, { controlVersion, enabled: true })
    } finally {
      await lease.release()
    }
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
      const ids = await driveIds()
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
      woken.add(requirementId ?? '*')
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
