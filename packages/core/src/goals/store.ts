import { join, relative } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { RequirementId } from '../types.js'
import { appendLine, readJsonFile, readJsonLines, writeFileAtomic } from '../store/fs-utils.js'
import { withFileLock } from '../store/file-lock.js'
import { assertRequirementId } from '../store/paths.js'
import { systemWrite } from '../engine/guard.js'
import type { GoalCheckpoint, RequirementGoal } from './types.js'

/** 目标版本冲突：调用方要重新读取目标后再改。 */
export class GoalVersionConflictError extends Error {
  readonly status = 409
}
export class GoalValidationError extends Error {
  readonly status = 400
}

export const goalsDir = (stores: ProjectStores): string => join(stores.meshonalDir, 'goals')
export const goalFile = (stores: ProjectStores, id: string): string => join(goalsDir(stores), `${assertRequirementId(id)}.json`)
export const checkpointFile = (stores: ProjectStores, id: string): string => join(goalsDir(stores), `${assertRequirementId(id)}.checkpoints.jsonl`)

/**
 * .meshonal/goals 会被 WriteGuard 扫描；目标是系统控制的元数据，不是 Agent 产物。
 * 只豁免这一笔写入的精确路径，不能把整个目录加进 metadata 白名单，否则 Agent 改目标文件也不会被发现。
 */
function controlledWrite<T>(stores: ProjectStores, file: string, fn: () => Promise<T>): Promise<T> {
  const path = relative(stores.projectDir, file)
  // 原子写会在受控窗口里创建再改名 file.<nonce>.tmp；临时文件也必须算系统写入，否则并发开始的 Agent 窗口会把它当成越界删除。
  return systemWrite(stores.projectDir, [path, `${path}.*.tmp`], fn)
}

export async function readGoal(stores: ProjectStores, id: string): Promise<RequirementGoal | undefined> {
  const goal = await readJsonFile<RequirementGoal>(goalFile(stores, id))
  if (goal === undefined) return undefined
  if (goal.requirementId !== id || !Number.isInteger(goal.version) || !Array.isArray(goal.criteria)) {
    throw new Error(`目标文件结构不合法：${goalFile(stores, id)}`)
  }
  return goal
}

/** 只在没有目标时初始化；已有目标原样返回，不递增版本。 */
export async function createGoalIfAbsent(
  stores: ProjectStores,
  id: string,
  build: () => RequirementGoal,
): Promise<RequirementGoal> {
  const file = goalFile(stores, id)
  return withFileLock(file, async () => {
    const current = await readGoal(stores, id)
    if (current) return current
    const goal = { ...build(), requirementId: assertRequirementId(id), version: 1 }
    await controlledWrite(stores, file, () => writeFileAtomic(file, `${JSON.stringify(goal, null, 2)}\n`))
    return goal
  })
}

/**
 * 目标写入只有一个入口：锁内读取 → 校验版本 → 修改 → 递增版本 → 原子写。
 * expectedVersion 不匹配时抛 409，避免用旧页面覆盖别人刚改的目标。
 * 回调允许异步：验收要在同一把锁里重新核对证据是否仍有效。
 */
export async function mutateGoal<T>(
  stores: ProjectStores,
  id: string,
  expectedVersion: number | undefined,
  mutate: (current: RequirementGoal | undefined) => Promise<{ goal: RequirementGoal; value?: T }> | { goal: RequirementGoal; value?: T },
): Promise<{ goal: RequirementGoal; value?: T }> {
  const file = goalFile(stores, id)
  return withFileLock(file, async () => {
    const current = await readGoal(stores, id)
    if (expectedVersion !== undefined) {
      // 0 表示"期望还没有目标"：首次人工建立目标时用，必须在同一把锁里完成"确认不存在 + 写入"。
      if (expectedVersion === 0) {
        if (current) throw new GoalVersionConflictError(`目标已存在（当前版本 ${current.version}），请刷新后重试`)
      } else {
        if (!current) throw new GoalVersionConflictError('目标还没有建立，请刷新后重试')
        if (current.version !== expectedVersion) throw new GoalVersionConflictError(`目标已被修改（当前版本 ${current.version}），请刷新后重试`)
      }
    }
    const result = await mutate(current)
    const now = new Date().toISOString()
    const goal: RequirementGoal = {
      ...result.goal,
      requirementId: assertRequirementId(id),
      version: (current?.version ?? 0) + 1,
      createdAt: current?.createdAt ?? result.goal.createdAt ?? now,
      updatedAt: now,
    }
    await controlledWrite(stores, file, () => writeFileAtomic(file, `${JSON.stringify(goal, null, 2)}\n`))
    return { goal, value: result.value }
  })
}

/** 同一运行的同一次终态只记一次；重试/恢复沿用 runId 但 endedAt 变了，要允许记新的终态。 */
export const checkpointKey = (checkpoint: Pick<GoalCheckpoint, 'runId' | 'runStatus' | 'runEndedAt'>): string =>
  `${checkpoint.runId}|${checkpoint.runStatus}|${checkpoint.runEndedAt ?? ''}`

/**
 * 检查点按终态去重：同一终态事件重放不会重复记账，也不会触发第二轮自动续跑。
 * decideAutoContinue 在锁内基于已有检查点判断，避免两个并发终态同时越过每小时上限。
 */
export async function appendCheckpoint(
  stores: ProjectStores,
  checkpoint: GoalCheckpoint,
  decideAutoContinue?: (rows: GoalCheckpoint[]) => boolean,
): Promise<{ recorded: boolean; autoContinue: boolean }> {
  const file = checkpointFile(stores, checkpoint.requirementId)
  return withFileLock(file, async () => {
    const rows = await readJsonLines<GoalCheckpoint>(file)
    const key = checkpointKey(checkpoint)
    if (rows.some((row) => checkpointKey(row) === key)) return { recorded: false, autoContinue: false }
    const autoContinue = decideAutoContinue?.(rows) === true
    await controlledWrite(stores, file, () => appendLine(file, JSON.stringify({ ...checkpoint, autoContinue })))
    return { recorded: true, autoContinue }
  })
}

export async function listCheckpoints(stores: ProjectStores, id: string): Promise<GoalCheckpoint[]> {
  return readJsonLines<GoalCheckpoint>(checkpointFile(stores, id))
}
