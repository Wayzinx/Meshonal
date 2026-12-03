import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { assertRequirementId } from '../store/paths.js'
import { openProject } from '../store/project.js'
import { controlGoalDrive, createGoalDrive, readGoalDrive } from './drive.js'
import { initializeGoal } from './service.js'
import { withFileLock } from '../store/file-lock.js'
import { runLiveness } from '../engine/lease.js'
import { harnessEnvFailure } from '../engine/harness-failure.js'
import type { Actor, RoomMessage, RunState } from '../types.js'

export interface LegacyGoalCriterion {
  id: string
  text: string
  required?: boolean
  status: 'pending' | 'met' | 'waived'
  evidence?: Array<{ path: string; version?: number; sha256?: string; runId?: string; at?: string; note?: string }>
  updatedAt?: string
}

export interface LegacyRequirementGoal {
  requirementId: string
  version: number
  objective: string
  criteria: LegacyGoalCriterion[]
  status: 'active' | 'blocked' | 'awaiting_acceptance' | 'accepted'
  nextAction?: string
  blocker?: string
  primaryWorkflow?: { workflowId: string; source?: string; confirmed?: boolean }
  updatedAt?: string
}

export type LegacyGoalDrivePhase = 'idle' | 'driving' | 'waiting' | 'paused' | 'circuit_open' | 'done'

export interface GoalDriveState {
  requirementId: string
  version: number
  enabled: boolean
  phase: LegacyGoalDrivePhase
  reason?: string
  failures: number
  stagnant: number
  ticksThisHour?: number
  hourWindowStart?: string
  createdAt: string
  updatedAt: string
  nextWakeAt?: string
  enabledBy?: Actor
  enabledAt?: string
  lastAction?: string
  lastActionAt?: string
  lastRunId?: string
  circuitUntil?: string
  circuitKind?: string
}

const MAX_TICKS_PER_HOUR = 12
const COOLDOWN_MS = 20_000
const CIRCUIT_THRESHOLD = 3
const CIRCUIT_BASE_MS = 5 * 60_000
const CIRCUIT_MAX_MS = 60 * 60_000
const STAGNANT_LIMIT = 6

const goalsDir = (meshonalDir: string) => join(meshonalDir, 'goals')
const goalPath = (meshonalDir: string, reqId: string) => join(goalsDir(meshonalDir), `${assertRequirementId(reqId)}.json`)
const drivePath = (meshonalDir: string, reqId: string) => join(goalsDir(meshonalDir), `${assertRequirementId(reqId)}.drive.json`)

export async function readRequirementGoal(meshonalDir: string, requirementId: string): Promise<LegacyRequirementGoal | undefined> {
  return readJsonFile<LegacyRequirementGoal>(goalPath(meshonalDir, requirementId))
}

export async function readGoalDriveState(meshonalDir: string, requirementId: string): Promise<GoalDriveState | undefined> {
  return readJsonFile<GoalDriveState>(drivePath(meshonalDir, requirementId))
}

export async function listGoalDriveStates(meshonalDir: string): Promise<GoalDriveState[]> {
  try {
    const files = await readdir(goalsDir(meshonalDir))
    const drives: GoalDriveState[] = []
    for (const file of files) {
      if (!file.endsWith('.drive.json')) continue
      const item = await readJsonFile<GoalDriveState>(join(goalsDir(meshonalDir), file))
      if (item?.requirementId) drives.push(item)
    }
    return drives.sort((a, b) => a.requirementId.localeCompare(b.requirementId))
  } catch {
    return []
  }
}

export async function saveGoalDriveState(meshonalDir: string, state: GoalDriveState): Promise<GoalDriveState> {
  await mkdir(goalsDir(meshonalDir), { recursive: true })
  await writeFileAtomic(drivePath(meshonalDir, state.requirementId), `${JSON.stringify(state, null, 2)}\n`)
  return state
}

export async function setLegacyGoalDriveEnabled(
  meshonalDir: string,
  requirementId: string,
  enabled: boolean,
  actor: Actor,
  reason?: string,
  now = new Date(),
): Promise<GoalDriveState> {
  return withFileLock(join(goalsDir(meshonalDir), `${requirementId}.drive`), async () => {
    const iso = now.toISOString()
    const prev = await readGoalDriveState(meshonalDir, requirementId)
    const next: GoalDriveState = {
      ...(prev ?? {
        requirementId,
        version: 0,
        enabled,
        phase: enabled ? 'idle' : 'paused',
        failures: 0,
        stagnant: 0,
        createdAt: iso,
        updatedAt: iso,
      }),
      version: (prev?.version ?? 0) + 1,
      enabled,
      phase: enabled ? 'idle' : 'paused',
      reason: reason ?? (enabled ? '已开启持续推进' : '已暂停持续推进'),
      updatedAt: iso,
      ...(enabled ? { enabledBy: actor, enabledAt: iso, failures: 0, stagnant: 0, circuitUntil: undefined, circuitKind: undefined, nextWakeAt: iso } : {}),
    }
    return saveGoalDriveState(meshonalDir, next)
  })
}

export async function setGoalDriveEnabled(meshonalDir: string, requirementId: string, enabled: boolean, actor: Actor, reason?: string) {
  const stores = await openProject(dirname(meshonalDir))
  if (stores.meshonalDir !== meshonalDir) throw new Error('持续推进必须指定本空间的 .meshonal 目录')
  const requirement = await stores.workspaces.getRequirement(requirementId)
  if (!requirement) throw new Error(`需求不存在：${requirementId}`)
  if (actor.type !== 'human') throw new Error('持续推进必须由人控制')
  const existing = await readGoalDrive(stores, requirementId)
  if (enabled) await initializeGoal(stores, requirement)
  if (!enabled && !existing) return createGoalDrive(stores, requirementId, { enabled, actor, reason: reason ?? '已暂停持续推进' })
  return controlGoalDrive(stores, requirementId, { action: enabled ? (existing?.enabled ? 'resume' : 'enable') : 'pause', note: reason }, actor)
}

export interface GoalDriverDeps {
  stores: ProjectStores
  resumeRun(requirementId: string, runId: string): Promise<void>
  dispatchDriveTurn(requirementId: string, message: RoomMessage): Promise<{ actions: string[]; error?: string } | undefined>
  pollMs?: number
  cooldownMs?: number
  now?: () => number
}

export interface GoalDriveTickResult {
  requirementId: string
  action: 'skipped' | 'waiting' | 'resumed_interrupted' | 'dispatched' | 'paused' | 'circuit_open' | 'done'
  reason?: string
}

/**
 * 需求级「持续推进驱动器」：
 * - 自动续跑因服务重启中断的运行（runLiveness === 'interrupted'）；
 * - 人类完成待办判断且无待处理事项时，自动唤醒 Lead 继续推进未满足验收项；
 * - 内置小时节流、连续环境故障指数熔断与无进展停滞保护，防止空烧 Token。
 */
export function createLegacyGoalDriver(deps: GoalDriverDeps) {
  const { stores } = deps
  const nowFn = deps.now ?? (() => Date.now())
  const cooldownMs = deps.cooldownMs ?? COOLDOWN_MS
  const inFlight = new Set<string>()
  let timer: ReturnType<typeof setInterval> | undefined

  async function tick(requirementId: string): Promise<GoalDriveTickResult> {
    if (inFlight.has(requirementId)) return { requirementId, action: 'skipped', reason: '正在调度中' }
    inFlight.add(requirementId)
    try {
      return await withFileLock(join(goalsDir(stores.meshonalDir), `${requirementId}.drive`), async () => {
        const now = nowFn()
        const iso = new Date(now).toISOString()
        const drive = await readGoalDriveState(stores.meshonalDir, requirementId)
        if (!drive?.enabled) return { requirementId, action: 'skipped', reason: '未开启持续推进' }

        const req = await stores.workspaces.getRequirement(requirementId)
        const goal = await readRequirementGoal(stores.meshonalDir, requirementId)
        if (!req || req.status === 'archived' || req.status === 'delivered' || goal?.status === 'accepted') {
          await saveGoalDriveState(stores.meshonalDir, { ...drive, phase: 'done', reason: '需求已交付或归档，持续推进收敛完成', updatedAt: iso })
          return { requirementId, action: 'done', reason: '需求已交付或归档' }
        }

        // 检查熔断窗口
        if (drive.circuitUntil && Date.parse(drive.circuitUntil) > now) {
          return { requirementId, action: 'circuit_open', reason: drive.reason }
        }

        // 检查待办阻塞（assumption 不阻塞运行）
        const pendingAtt = (await stores.attention.list({ requirementId, pending: true })).filter((a) => a.kind !== 'assumption')
        if (pendingAtt.length > 0) {
          const ask = pendingAtt[0]!.ask.slice(0, 120)
          await saveGoalDriveState(stores.meshonalDir, { ...drive, phase: 'waiting', reason: `等待人工处理：${ask}`, updatedAt: iso })
          return { requirementId, action: 'waiting', reason: ask }
        }

        // 检查运行态：若有中断的运行，自动恢复；若有真正在跑的运行，耐心等待
        const runs = (await stores.runs.list({ requirementId })).filter((r) => r.workflowId !== 'lead')
        for (const run of runs) {
          if (run.status === 'running') {
            const live = await runLiveness(stores, run.runId, run)
            if (live === 'interrupted') {
              await deps.resumeRun(requirementId, run.runId)
              await saveGoalDriveState(stores.meshonalDir, {
                ...drive,
                phase: 'driving',
                reason: `自动恢复中断的运行 ${run.runId}`,
                lastAction: 'resume_interrupted',
                lastActionAt: iso,
                lastRunId: run.runId,
                updatedAt: iso,
              })
              return { requirementId, action: 'resumed_interrupted', reason: run.runId }
            }
            if (live === 'active') {
              await saveGoalDriveState(stores.meshonalDir, { ...drive, phase: 'driving', reason: `运行 ${run.runId} 正在执行中`, lastRunId: run.runId, updatedAt: iso })
              return { requirementId, action: 'skipped', reason: '已有运行在执行中' }
            }
          }
        }

        // 若有未满足验收项（或无 goal 定义但需求仍为 active）则检查冷却与速率上限
        const unmet = goal ? goal.criteria.filter((c) => c.required !== false && c.status === 'pending') : []
        if (goal && unmet.length === 0) {
          await saveGoalDriveState(stores.meshonalDir, { ...drive, phase: 'waiting', reason: '必选验收项已全部满足，等待人工验收交付', updatedAt: iso })
          return { requirementId, action: 'waiting', reason: '等待人工验收交付' }
        }

        if (drive.lastActionAt && now - Date.parse(drive.lastActionAt) < cooldownMs) {
          return { requirementId, action: 'skipped', reason: '冷却窗口内' }
        }

        const windowStart = drive.hourWindowStart ? Date.parse(drive.hourWindowStart) : 0
        const sameHour = now - windowStart < 3600_000
        const ticksThisHour = sameHour ? (drive.ticksThisHour ?? 0) : 0
        if (ticksThisHour >= MAX_TICKS_PER_HOUR) {
          const nextWake = new Date((sameHour ? windowStart : now) + 3600_000).toISOString()
          await saveGoalDriveState(stores.meshonalDir, { ...drive, phase: 'waiting', reason: `本小时推进次数已达上限（${MAX_TICKS_PER_HOUR}），稍后自动继续`, nextWakeAt: nextWake, updatedAt: iso })
          return { requirementId, action: 'waiting', reason: '达到每小时推进上限' }
        }

        if (drive.stagnant >= STAGNANT_LIMIT) {
          await saveGoalDriveState(stores.meshonalDir, { ...drive, enabled: false, phase: 'paused', reason: `连续 ${drive.stagnant} 轮无实质推进动作，已自动暂停防止空转；请检查卡点后再恢复`, updatedAt: iso })
          return { requirementId, action: 'paused', reason: '连续停滞自动暂停' }
        }

        const latestRun = runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]
        const unmetSummary = unmet.length
          ? unmet.slice(0, 5).map((c) => `- ${c.id}: ${c.text.slice(0, 120)}`).join('\n')
          : '- 推进当前需求直至可交付验收'
        const promptText = [
          `@lead 【持续推进调度】当前无阻塞待办且无在途运行，请针对未满足项执行一个实质动作（启动/续跑主流程或派发有边界任务）；只有缺少无法自行获取的外部决策/凭据时才发起单个待办。`,
          `未满足验收项：\n${unmetSummary}`,
          latestRun ? `最近一次运行：${latestRun.runId}（${latestRun.workflowId}，状态 ${latestRun.status}）` : '',
          goal?.nextAction ? `上次记录的下一步：${goal.nextAction}` : '',
        ].filter(Boolean).join('\n')

        const trigger: RoomMessage = {
          id: `goal-drive-${requirementId}-${now}`,
          seq: 0,
          roomId: requirementId,
          at: iso,
          author: { type: 'system', id: 'goal-driver' },
          kind: 'text',
          mentions: ['lead'],
          text: promptText,
        }

        try {
          const outcome = await deps.dispatchDriveTurn(requirementId, trigger)
          const actions = outcome?.actions ?? []
          const worked = actions.some((a) => ['start_run', 'resume_run', 'retry_run', 'dispatch_task', 'request_human'].includes(a))
          const stagnant = worked ? 0 : drive.stagnant + 1
          await saveGoalDriveState(stores.meshonalDir, {
            ...drive,
            phase: worked ? 'driving' : 'idle',
            reason: outcome?.error ? `推进异常：${outcome.error}` : worked ? `已自动触发推进：${actions.join('、')}` : '本轮未产生实质动作',
            failures: 0,
            stagnant,
            ticksThisHour: ticksThisHour + 1,
            hourWindowStart: sameHour && drive.hourWindowStart ? drive.hourWindowStart : iso,
            lastAction: actions.join('、') || 'noop',
            lastActionAt: iso,
            nextWakeAt: new Date(now + cooldownMs).toISOString(),
            updatedAt: iso,
            circuitUntil: undefined,
            circuitKind: undefined,
          })
          return { requirementId, action: 'dispatched', reason: actions.join('、') || 'noop' }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const kind = harnessEnvFailure(message)
          const failures = drive.failures + 1
          const openCircuit = Boolean(kind) && failures >= CIRCUIT_THRESHOLD
          const backoffMs = openCircuit ? Math.min(CIRCUIT_MAX_MS, CIRCUIT_BASE_MS * Math.pow(2, Math.max(0, failures - CIRCUIT_THRESHOLD))) : cooldownMs
          await saveGoalDriveState(stores.meshonalDir, {
            ...drive,
            phase: openCircuit ? 'circuit_open' : 'idle',
            reason: openCircuit ? `连续 ${failures} 次环境故障（${kind}），熔断冷却 ${Math.round(backoffMs / 60_000)} 分钟` : `推进失败：${message.slice(0, 180)}`,
            failures,
            updatedAt: iso,
            nextWakeAt: new Date(now + backoffMs).toISOString(),
            ...(openCircuit ? { circuitUntil: new Date(now + backoffMs).toISOString(), circuitKind: kind } : {}),
          })
          return { requirementId, action: openCircuit ? 'circuit_open' : 'skipped', reason: message }
        }
      })
    } finally {
      inFlight.delete(requirementId)
    }
  }

  async function tickAll(): Promise<GoalDriveTickResult[]> {
    const states = await listGoalDriveStates(stores.meshonalDir)
    const results: GoalDriveTickResult[] = []
    for (const st of states) {
      if (!st.enabled) continue
      results.push(await tick(st.requirementId))
    }
    return results
  }

  function wake(requirementId: string): void {
    void tick(requirementId).catch(() => undefined)
  }

  function onRunSettled(state: RunState): void {
    if (state.workflowId === 'lead') return
    wake(state.requirementId)
  }

  function start(): void {
    if (timer) return
    timer = setInterval(() => {
      void tickAll().catch(() => undefined)
    }, deps.pollMs ?? 15_000)
    timer.unref()
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  return { tick, tickAll, wake, onRunSettled, start, stop }
}

export * from './types.js'
export {
  acceptGoal,
  applyGoalStatus,
  buildGoal,
  checkEvidence,
  completionOf,
  criteriaHash,
  goalContext,
  goalDefinitionHash,
  goalView,
  initializeGoal,
  legacyView,
  objectiveOf,
  parseCriteria,
  readGoalView,
  reconcileGoalStatus,
  recordGoalProgress,
  reopenGoal,
  requirementStatus,
  resumeGoalDriveIfIncomplete,
  syncRequirementStatus,
  updateGoal,
  GoalValidationError,
  GoalVersionConflictError,
  type BuildGoalOptions,
  type EvidenceInspection,
} from './service.js'
export {
  appendCheckpoint,
  checkpointFile,
  checkpointKey,
  createGoalIfAbsent,
  goalFile,
  goalsDir,
  listCheckpoints,
  mutateGoal,
  readGoal,
} from './store.js'
export { recordRunFinished, type FollowUpOptions, type FollowUpResult } from './follow-up.js'
export {
  acquireGoalDriveLease,
  controlGoalDrive,
  createGoalDrive,
  driveFile,
  driveLeaseFile,
  driveView,
  enableGoalDrive,
  pauseGoalDrive,
  readGoalDrive,
  resumeGoalDrive,
  resumeGoalDriveOnReopen,
  saveGoalDriveRuntime,
  stopGoalDriveOnAccept,
  type GoalDriveAction,
  type GoalDriveControlInput,
  type GoalDriveLease,
  type GoalDrivePatch,
  type GoalDrivePhase,
  type GoalDriveRecord,
  type GoalDriveView,
} from './drive.js'
export { createGoalDriver, type GoalDriver, type GoalDriverLead, type GoalDriverOptions, type GoalDriverTickInput, type GoalDriverTickResult } from './driver.js'
