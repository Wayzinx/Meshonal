import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, RequirementId, Timestamp } from '../types.js'
import { isEnoent, readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { withFileLock } from '../store/file-lock.js'
import { assertRequirementId } from '../store/paths.js'
import { acquireProcessFile } from '../store/process-file.js'
import { systemWrite } from '../engine/guard.js'
import { formatMoment } from '../engine/retry-at.js'
import { GoalValidationError, GoalVersionConflictError, goalsDir } from './store.js'

/**
 * 持续推进控制：每个需求一份 sidecar（.meshonal/goals/<id>.drive.json），独立于目标 objective/criteria 版本。
 * - version 只由人的控制动作（enable / pause / resume）递增；driver 的 phase / nextWakeAt / heartbeat 更新不碰它。
 *   这样页面上的暂停按钮不会因为后台每秒写状态而 409。
 * - 没有 sidecar 的历史目标默认不开启，避免一次升级把存量需求全部启动。
 */
export type GoalDrivePhase =
  /** 没有新进展，先不叫 Lead；没开启时也是它。 */
  | 'idle'
  /** 有新进展，马上叫 Lead。 */
  | 'scheduled'
  /** 有运行在跑，或 Lead 正在想。 */
  | 'working'
  /** 在等一件具体的事：待办、提案、验收…… */
  | 'waiting'
  /** 自己停下来等人：连着几回合没进展，或 Lead 连着没跑成。 */
  | 'blocked'
  | 'paused' | 'stopped' | 'error'

/** 上一回合之后发生的、值得再叫一次 Lead 的事（goals/news.ts）。 */
export interface GoalDriveNews {
  text: string
  /** 人做的：算有人参与，重新计回合数，也能让停下的继续。 */
  byHuman?: boolean
}

export interface GoalDriveLease {
  pid?: number
  host?: string
  token: string
  at: Timestamp
}

/**
 * 环境故障熔断状态：只由 driver 维护，不递增控制版本。
 * 连续同类环境失败达到阈值后 openedAt/retryAt 才出现；冷却结束只放一次半开探测。
 */
export interface GoalDriveCircuit {
  /** 失败类别指纹（harness-failure 的类别标签），同类连续失败才累加。 */
  fingerprint: string
  kind: string
  count: number
  lastFailureAt?: Timestamp
  lastCause?: string
  /** 失败时实际使用的 selector 身份，便于人工判断 fallback 链是否生效。 */
  selector?: string
  openedAt?: Timestamp
  retryAt?: Timestamp
  cooldownMs?: number
  probes?: number
}

/**
 * 长期产出观测：与 WORK_ACTIONS 无关，派发成功不会清空。
 * 只按已结算的非 Lead 工作运行计数，并按必选验收项的真实完成状态判断是否取得进展。
 */
export interface GoalDriveObservation {
  /** 已计入观测的已结算运行；同一次运行不重复计数。 */
  observed: string[]
  completedWorkRuns: number
  /** 必选验收项完成集合的指纹，用于识别真实进展。 */
  criteriaFingerprint: string
  metRequired: string[]
  /** 本目标定义下曾验证关闭的必选项；回退再关闭不伪装成新的进展。 */
  closedRequired?: string[]
  /** 已验证的精确 path/version/hash 身份；状态回退不删除，新的有效证明可视为进展。 */
  verifiedProofs?: Record<string, string[]>
  goalHash: string
  lastRunId?: string
  lastObservedAt?: Timestamp
  resetReason?: string
  diagnostic?: string
}

export interface GoalDriveRecord {
  requirementId: RequirementId
  /** 控制版本：只有人开启/暂停/恢复时递增。 */
  version: number
  enabled: boolean
  phase: GoalDrivePhase
  reason?: string
  nextWakeAt?: Timestamp
  enabledBy?: Actor
  enabledAt?: Timestamp
  pausedBy?: Actor
  pausedAt?: Timestamp
  stoppedBy?: Actor
  stoppedAt?: Timestamp
  /** 目标被接受时若推进是开启的，reopen 只恢复这次明确授权过的推进意图。 */
  autoResumeOnReopen?: boolean
  failures: number
  stagnant: number
  lastAction?: string
  lastActionAt?: Timestamp
  lastRunId?: string
  circuit?: GoalDriveCircuit
  observation?: GoalDriveObservation
  /** 仅 checkEvidence/complete:true 写入的精确证明身份；普通证据登记不产生重新验证。 */
  checkedProofs?: Record<string, string[]>
  /** 上一回合开始的时刻和当时已经中断的运行：这以后的变化才算新进展。 */
  seen?: { at: Timestamp; interrupted?: string[] }
  /** 事后查不出时间的新进展（人点了继续、验收证据失效）先记在这里，叫完一回合清空。 */
  news?: GoalDriveNews
  /** 上次有人参与或验收有进展之后，叫了几回合 Lead。 */
  rounds?: number
  lease?: GoalDriveLease
  createdAt: Timestamp
  updatedAt: Timestamp
}

export interface GoalDriveCircuitView {
  kind: string
  count: number
  openedAt?: Timestamp
  retryAt?: Timestamp
  cooldownMs?: number
  probes?: number
}

export interface GoalDriveObservationView {
  completedWorkRuns: number
  metRequired: string[]
  lastRunId?: string
  lastObservedAt?: Timestamp
  resetReason?: string
  diagnostic?: string
}

/** 给 UI / API 的读模型：不暴露租约细节和内部计数。 */
export interface GoalDriveView {
  enabled: boolean
  version: number
  phase: GoalDrivePhase
  reason?: string
  nextWakeAt?: Timestamp
  enabledBy?: Actor
  enabledAt?: Timestamp
  pausedBy?: Actor
  pausedAt?: Timestamp
  failures: number
  stagnant: number
  lastAction?: string
  lastActionAt?: Timestamp
  lastRunId?: string
  circuit?: GoalDriveCircuitView
  observation?: GoalDriveObservationView
}

/** 全部必选项有效时，读模型立即隐藏旧停滞；driver 下一次扫描会持久清除计数。 */
export function fulfilledDriveView(view: GoalDriveView): GoalDriveView {
  if (!view.observation) return view
  const diagnostic = view.observation.diagnostic
  return { ...view,
    reason: diagnostic ? view.reason?.replace(diagnostic, '').replace(/；+$/, '') || undefined : view.reason,
    observation: { ...view.observation, completedWorkRuns: 0, diagnostic: undefined },
  }
}

export type GoalDriveAction = 'enable' | 'pause' | 'resume'

export interface GoalDriveControlInput {
  action: GoalDriveAction
  /** 控制版本；不匹配时 409，避免用旧页面覆盖别人刚做的暂停/开启。 */
  expectedVersion?: number
  note?: string
}

export const driveFile = (stores: ProjectStores, id: string): string =>
  join(goalsDir(stores), `${assertRequirementId(id)}.drive.json`)

export const driveLeaseFile = (stores: ProjectStores, id: string): string =>
  join(stores.meshonalDir, 'runs', '.goal-drive', `${assertRequirementId(id)}.lease`)

export const goalProofIdentity = (proof: { path: string; version: number; sha256: string }): string =>
  JSON.stringify([proof.path, proof.version, proof.sha256])

/** 不改变控制意图或目标；只记录已通过现有证据校验的明确完成声明，供观测区分证据登记。 */
export async function recordCheckedGoalProof(stores: ProjectStores, id: string, criterionId: string, proof: { path: string; version: number; sha256: string }): Promise<void> {
  const file = driveFile(stores, id)
  await withFileLock(file, async () => {
    const current = await readGoalDrive(stores, id)
    if (!current) return
    const identity = goalProofIdentity(proof)
    const previous = current.checkedProofs?.[criterionId] ?? []
    if (previous.includes(identity)) return
    const record: GoalDriveRecord = { ...current, checkedProofs: { ...current.checkedProofs, [criterionId]: [...previous, identity] }, updatedAt: new Date().toISOString() }
    await controlledWrite(stores, file, () => writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`))
  })
}

/** .meshonal/goals 是系统控制的元数据；只豁免这一笔精确路径和原子临时文件。 */
function controlledWrite<T>(stores: ProjectStores, file: string, fn: () => Promise<T>): Promise<T> {
  const path = relative(stores.projectDir, file)
  return systemWrite(stores.projectDir, [path, `${path}.*.tmp`], fn)
}

/** 执行器没恢复、长期停滞是持续状态：即使本轮 reason 在说别的，开着时也要一直看得到。 */
function viewReason(record: GoalDriveRecord): string | undefined {
  if (!record.enabled) return record.reason
  const extras: string[] = []
  const circuit = record.circuit
  if (circuit?.openedAt && circuit.retryAt && record.phase !== 'error') {
    extras.push(`执行器还没恢复（${circuit.kind}），${formatMoment(Date.parse(circuit.retryAt))} 再试`)
  }
  const diagnostic = record.observation?.diagnostic
  if (diagnostic && !record.reason?.includes(diagnostic)) extras.push(diagnostic)
  const reason = [record.reason, ...extras].filter(Boolean).join('；')
  return reason || undefined
}

export function driveView(record?: GoalDriveRecord): GoalDriveView {
  if (!record) return { enabled: false, version: 0, phase: 'idle', failures: 0, stagnant: 0 }
  const reason = viewReason(record)
  const circuit = record.circuit
  const observation = record.observation
  return {
    enabled: record.enabled,
    version: record.version,
    phase: record.phase,
    ...(reason ? { reason } : {}),
    ...(record.nextWakeAt ? { nextWakeAt: record.nextWakeAt } : {}),
    ...(record.enabledBy ? { enabledBy: record.enabledBy } : {}),
    ...(record.enabledAt ? { enabledAt: record.enabledAt } : {}),
    ...(record.pausedBy ? { pausedBy: record.pausedBy } : {}),
    ...(record.pausedAt ? { pausedAt: record.pausedAt } : {}),
    failures: record.failures,
    stagnant: record.stagnant,
    ...(record.lastAction ? { lastAction: record.lastAction } : {}),
    ...(record.lastActionAt ? { lastActionAt: record.lastActionAt } : {}),
    ...(record.lastRunId ? { lastRunId: record.lastRunId } : {}),
    ...(circuit && (circuit.count > 0 || circuit.openedAt) ? { circuit: {
      kind: circuit.kind, count: circuit.count,
      ...(circuit.openedAt ? { openedAt: circuit.openedAt } : {}),
      ...(circuit.retryAt ? { retryAt: circuit.retryAt } : {}),
      ...(circuit.cooldownMs !== undefined ? { cooldownMs: circuit.cooldownMs } : {}),
      ...(circuit.probes !== undefined ? { probes: circuit.probes } : {}),
    } } : {}),
    ...(observation ? { observation: {
      completedWorkRuns: observation.completedWorkRuns,
      metRequired: observation.metRequired,
      ...(observation.lastRunId ? { lastRunId: observation.lastRunId } : {}),
      ...(observation.lastObservedAt ? { lastObservedAt: observation.lastObservedAt } : {}),
      ...(observation.resetReason ? { resetReason: observation.resetReason } : {}),
      ...(observation.diagnostic ? { diagnostic: observation.diagnostic } : {}),
    } } : {}),
  }
}

/** 读请求只读文件，不初始化、不写盘。 */
export async function readGoalDrive(stores: ProjectStores, id: string): Promise<GoalDriveRecord | undefined> {
  const record = await readJsonFile<Omit<GoalDriveRecord, 'phase'> & {
    phase: GoalDrivePhase | 'driving' | 'done' | 'circuit_open'; circuitUntil?: Timestamp; circuitKind?: string
  }>(driveFile(stores, id))
  if (record === undefined) return undefined
  if (record.requirementId !== id || !Number.isInteger(record.version) || typeof record.enabled !== 'boolean' || typeof record.phase !== 'string') {
    throw new Error(`持续推进文件结构不合法：${driveFile(stores, id)}`)
  }
  if (record.phase === 'done') return { ...record, phase: 'stopped', enabled: false }
  if (record.phase === 'driving') return { ...record, phase: 'working' }
  if (record.phase === 'circuit_open') {
    const kind = record.circuitKind ?? '环境故障'
    const circuit = record.circuit ?? { fingerprint: kind, kind, count: record.failures, openedAt: record.updatedAt, retryAt: record.circuitUntil }
    return { ...record, phase: 'error', circuit }
  }
  return { ...record, phase: record.phase }
}

/** 有控制记录的需求 id；从没开过的没有。 */
export async function goalDriveIds(stores: ProjectStores): Promise<string[]> {
  try {
    const entries = await readdir(goalsDir(stores), { withFileTypes: true })
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.drive.json')).map((entry) => entry.name.slice(0, -'.drive.json'.length)).sort()
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
}

export async function listGoalDrives(stores: ProjectStores): Promise<GoalDriveRecord[]> {
  const records = await Promise.all((await goalDriveIds(stores)).map((id) => readGoalDrive(stores, id)))
  return records.filter((record) => record !== undefined)
}

type DriveMutateResult<T> = { record: GoalDriveRecord; value?: T }

/**
 * 控制写入的唯一入口：锁内读 → 校验控制版本 → 修改 → 递增控制版本 → 原子写。
 * 无 sidecar 时 expectedVersion 只能是 0 / 未传；pause/resume 会明确拒绝。
 */
async function mutateGoalDrive<T>(
  stores: ProjectStores,
  id: string,
  expectedVersion: number | undefined,
  mutate: (current: GoalDriveRecord | undefined) => DriveMutateResult<T> | Promise<DriveMutateResult<T>>,
): Promise<{ record: GoalDriveRecord; value?: T }> {
  const file = driveFile(stores, id)
  return withFileLock(file, async () => {
    const current = await readGoalDrive(stores, id)
    if (expectedVersion !== undefined && expectedVersion !== (current?.version ?? 0)) {
      throw new GoalVersionConflictError(`持续推进控制已被修改（当前版本 ${current?.version ?? 0}），请刷新后重试`)
    }
    const result = await mutate(current)
    const now = new Date().toISOString()
    const record: GoalDriveRecord = {
      ...result.record,
      requirementId: assertRequirementId(id),
      version: (current?.version ?? 0) + 1,
      createdAt: current?.createdAt ?? result.record.createdAt ?? now,
      updatedAt: now,
    }
    await controlledWrite(stores, file, () => writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`))
    return { record, value: result.value }
  })
}

/** 从没开关过的需求，第一次操作的起点。 */
function freshDrive(id: string): GoalDriveRecord {
  const now = new Date().toISOString()
  return { requirementId: id, version: 0, enabled: false, phase: 'idle', failures: 0, stagnant: 0, createdAt: now, updatedAt: now }
}

export function assertHuman(actor: Actor, operation: string): void {
  if (actor.type !== 'human') throw new GoalValidationError(`${operation}只能由人操作；Agent 不能开启、暂停或恢复持续推进`)
}

async function enableDrive(stores: ProjectStores, id: string, input: GoalDriveControlInput, actor: Actor): Promise<GoalDriveRecord> {
  const reason = input.note?.trim() || undefined
  const { record } = await mutateGoalDrive(stores, id, input.expectedVersion, (current) => {
    const now = new Date().toISOString()
    const base = current ?? freshDrive(id)
    if (base.enabled && base.phase !== 'paused' && base.phase !== 'stopped' && input.action !== 'resume') return { record: base }
    return {
      record: {
        ...base,
        enabled: true,
        phase: 'scheduled',
        reason,
        nextWakeAt: now,
        enabledBy: actor,
        enabledAt: now,
        pausedBy: undefined,
        pausedAt: undefined,
        stoppedBy: undefined,
        stoppedAt: undefined,
        autoResumeOnReopen: false,
        failures: 0,
        stagnant: 0,
        rounds: 0,
        news: { text: reason ?? (input.action === 'resume' ? '有人让你接着推进' : '有人开启了持续推进'), byHuman: true },
        // 人明确恢复/重新开启就是一次授权重置；心跳和进程重启不走这里。
        circuit: undefined,
      },
    }
  })
  return record
}

export async function enableGoalDrive(stores: ProjectStores, id: string, input: Omit<GoalDriveControlInput, 'action'>, actor: Actor): Promise<GoalDriveRecord> {
  assertHuman(actor, '开启持续推进')
  return enableDrive(stores, id, { ...input, action: 'enable' }, actor)
}

export async function resumeGoalDrive(stores: ProjectStores, id: string, input: Omit<GoalDriveControlInput, 'action'>, actor: Actor): Promise<GoalDriveRecord> {
  assertHuman(actor, '恢复持续推进')
  return enableDrive(stores, id, { ...input, action: 'resume' }, actor)
}

export async function pauseGoalDrive(stores: ProjectStores, id: string, input: Omit<GoalDriveControlInput, 'action'>, actor: Actor): Promise<GoalDriveRecord> {
  assertHuman(actor, '暂停持续推进')
  const { record } = await mutateGoalDrive(stores, id, input.expectedVersion, (current) => {
    const now = new Date().toISOString()
    const base = current ?? freshDrive(id)
    if (!base.enabled && base.phase === 'paused') return { record: base }
    return {
      record: {
        ...base,
        enabled: false,
        phase: 'paused',
        reason: input.note?.trim() || undefined,
        nextWakeAt: undefined,
        pausedBy: actor,
        pausedAt: now,
        stoppedBy: undefined,
        stoppedAt: undefined,
        autoResumeOnReopen: false,
        lease: undefined,
      },
    }
  })
  return record
}

export async function controlGoalDrive(stores: ProjectStores, id: string, input: GoalDriveControlInput, actor: Actor): Promise<GoalDriveRecord> {
  switch (input.action) {
    case 'enable': return enableGoalDrive(stores, id, input, actor)
    case 'resume': return resumeGoalDrive(stores, id, input, actor)
    case 'pause': return pauseGoalDrive(stores, id, input, actor)
    default: throw new GoalValidationError(`未知的持续推进控制：${String(input.action)}`)
  }
}

/**
 * 目标被接受：自动停止推进。若停止前是开启状态，记下 autoResumeOnReopen，reopen 时只恢复这次明确授权。
 * 人已经暂停/停止的，不因接受动作改变授权意图。
 */
export async function stopGoalDriveOnAccept(stores: ProjectStores, id: string, actor: Actor): Promise<void> {
  const file = driveFile(stores, id)
  await withFileLock(file, async () => {
    const current = await readGoalDrive(stores, id)
    if (!current) return
    const now = new Date().toISOString()
    const record: GoalDriveRecord = current.enabled
      ? { ...current, enabled: false, phase: 'stopped', reason: '目标已被人工接受，持续推进停止', nextWakeAt: undefined,
          stoppedBy: actor, stoppedAt: now, autoResumeOnReopen: true, lease: undefined, updatedAt: now }
      : { ...current, autoResumeOnReopen: false, updatedAt: now }
    if (record.observation) record.observation = { ...record.observation, completedWorkRuns: 0, diagnostic: undefined,
      resetReason: '目标已被人工接受，清除长期停滞' }
    await controlledWrite(stores, file, () => writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`))
  })
}

/** 撤销验收：只恢复接受前明确开启过的推进意图；人暂停的保持暂停。 */
export async function resumeGoalDriveOnReopen(stores: ProjectStores, id: string): Promise<void> {
  const file = driveFile(stores, id)
  await withFileLock(file, async () => {
    const current = await readGoalDrive(stores, id)
    if (!current || current.enabled || current.autoResumeOnReopen !== true || current.phase !== 'stopped') return
    const now = new Date().toISOString()
    const record: GoalDriveRecord = { ...current, enabled: true, phase: 'scheduled', reason: '目标重新打开，恢复之前授权的持续推进',
      nextWakeAt: now, enabledAt: now, stoppedBy: undefined, stoppedAt: undefined, autoResumeOnReopen: false, failures: 0, stagnant: 0,
      rounds: 0, news: { text: '目标重新打开', byHuman: true }, circuit: undefined, updatedAt: now }
    await controlledWrite(stores, file, () => writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`))
  })
}

export type GoalDrivePatch = Partial<Pick<GoalDriveRecord,
  'enabled' | 'phase' | 'reason' | 'nextWakeAt' | 'failures' | 'stagnant' | 'lastAction' | 'lastActionAt' | 'lastRunId' |
  'circuit' | 'observation' | 'seen' | 'news' | 'rounds' | 'lease' | 'stoppedBy' | 'stoppedAt' | 'autoResumeOnReopen'>>

/**
 * driver 的运行时状态更新：不递增控制版本，且带 controlVersion/enabled 守卫。
 * 人暂停与在途 tick 并发时，旧 tick 不能把 enabled 覆盖回 true。
 */
export async function saveGoalDriveRuntime(
  stores: ProjectStores,
  id: string,
  patch: GoalDrivePatch,
  guard: { controlVersion?: number; enabled?: boolean } = {},
): Promise<GoalDriveRecord | undefined> {
  const file = driveFile(stores, id)
  return withFileLock(file, async () => {
    const current = await readGoalDrive(stores, id)
    if (!current) return undefined
    if (guard.controlVersion !== undefined && current.version !== guard.controlVersion) return current
    if (guard.enabled !== undefined && current.enabled !== guard.enabled) return current
    const record: GoalDriveRecord = { ...current, ...patch, updatedAt: new Date().toISOString() }
    await controlledWrite(stores, file, () => writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`))
    return record
  })
}

export type GoalDriveLeaseResult = { release: () => Promise<void>; token: string; owner?: undefined } | { owner: { pid?: number; host?: string }; release?: undefined; token?: undefined }

/** 跨进程互斥：活进程持有时返回 owner；旧进程已死亡时 acquireProcessFile 会安全回收。 */
export async function acquireGoalDriveLease(stores: ProjectStores, id: string): Promise<GoalDriveLeaseResult> {
  const file = driveLeaseFile(stores, id)
  await mkdir(dirname(file), { recursive: true })
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const acquired = await acquireProcessFile(file, { token, startedAt: new Date().toISOString() })
  if (!('release' in acquired)) return { owner: acquired.owner }
  return { release: acquired.release, token }
}
