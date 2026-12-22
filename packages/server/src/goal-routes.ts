import { acceptGoal, checkEvidence, driveView, GoalValidationError, GoalVersionConflictError, listCheckpoints, listGoalDrives, readGoal, readGoalDrive, readGoalView, reopenGoal, switchGoalDrive, updateGoal, type GoalAcceptInput, type GoalDriveAction, type GoalEvidenceInput, type GoalUpdateInput, type ProjectStores } from '@meshonal/core'
import { actor, body, HttpError, requires, text } from './http.js'
import { requirement } from './read-model.js'
import type { Handler } from './routes.js'

export interface GoalCallbacks {
  onGoalDriveWake?: (projectDir: string, requirementId: string) => void | Promise<void>
}

export function goalRoutes(add: (method: string, path: string, handler: Handler) => void, catalog: GoalCallbacks) {
  const goalCall = async <T>(call: () => Promise<T>): Promise<T> => {
    try { return await call() } catch (error) {
      if (error instanceof GoalVersionConflictError || error instanceof GoalValidationError) throw new HttpError(error.status, error.message)
      throw error
    }
  }
  const optionalString = (value: unknown, name: string): string | undefined => {
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new HttpError(400, `${name} 必须是字符串`)
    return value
  }
  const optionalNullableString = (value: unknown, name: string): string | null | undefined => {
    if (value === undefined || value === null) return value
    if (typeof value !== 'string') throw new HttpError(400, `${name} 必须是字符串或 null`)
    return value
  }
  const versionOf = (value: unknown, name: string, required = false, allowZero = false): number | undefined => {
    if (value === undefined) {
      if (required) throw new HttpError(400, `${name} 不能为空`)
      return undefined
    }
    // 目标首次建立时 expectedVersion=0 表示"期望还没有目标"；产物/验收版本仍然必须是正整数。
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) throw new HttpError(400, `${name} 必须是${allowZero ? '非负' : '正'}整数`)
    return value
  }
  const parseCriteria = (value: unknown): GoalUpdateInput['criteria'] => {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) throw new HttpError(400, 'criteria 必须是数组')
    return value.map((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, `criteria[${index}] 必须是对象`)
      const row = item as Record<string, unknown>
      if (typeof row.text !== 'string') throw new HttpError(400, `criteria[${index}].text 必须是字符串`)
      if (row.id !== undefined && typeof row.id !== 'string') throw new HttpError(400, `criteria[${index}].id 必须是字符串`)
      if (row.required !== undefined && typeof row.required !== 'boolean') throw new HttpError(400, `criteria[${index}].required 必须是布尔值`)
      return { text: row.text, ...(row.id === undefined ? {} : { id: row.id }), ...(row.required === undefined ? {} : { required: row.required }) }
    })
  }
  const parseGoalUpdate = (input: Record<string, unknown>): GoalUpdateInput => ({
    ...(optionalString(input.objective, 'objective') === undefined ? {} : { objective: input.objective as string }),
    ...(parseCriteria(input.criteria) === undefined ? {} : { criteria: parseCriteria(input.criteria) }),
    ...(optionalNullableString(input.blocker, 'blocker') === undefined ? {} : { blocker: input.blocker as string | null }),
    ...(optionalNullableString(input.nextAction, 'nextAction') === undefined ? {} : { nextAction: input.nextAction as string | null }),
    ...(optionalNullableString(input.primaryWorkflow, 'primaryWorkflow') === undefined ? {} : { primaryWorkflow: input.primaryWorkflow as string | null }),
    ...(versionOf(input.expectedVersion, 'expectedVersion', false, true) === undefined ? {} : { expectedVersion: input.expectedVersion as number }),
  })
  const parseGoalEvidence = (input: Record<string, unknown>): GoalEvidenceInput => {
    const criterionId = text(input.criterionId, 'criterionId')
    const path = text(input.path, 'path')
    const version = versionOf(input.version, 'version', true)!
    const runId = optionalString(input.runId, 'runId')
    const note = optionalString(input.note, 'note')
    return { criterionId, path, version, ...(runId === undefined ? {} : { runId }), ...(note === undefined ? {} : { note }),
      ...(versionOf(input.expectedVersion, 'expectedVersion') === undefined ? {} : { expectedVersion: input.expectedVersion as number }) }
  }
  const parseGoalAccept = (input: Record<string, unknown>): GoalAcceptInput => {
    const note = optionalString(input.note, 'note')
    const criteriaHash = optionalString(input.criteriaHash, 'criteriaHash')
    const waive = input.waive
    if (waive !== undefined && (!Array.isArray(waive) || waive.some((item) => typeof item !== 'string'))) throw new HttpError(400, 'waive 必须是验收项 id 数组')
    return { expectedVersion: versionOf(input.expectedVersion, 'expectedVersion', true, true)!, ...(waive === undefined ? {} : { waive: waive as string[] }), ...(note === undefined ? {} : { note }), ...(criteriaHash === undefined ? {} : { criteriaHash }) }
  }
  const goalViewOf = async (stores: ProjectStores, id: string) => readGoalView(stores, await requirement(stores, id))
  add('GET', '/api/goals/drive', async ({ stores }) => (await listGoalDrives(stores)).map((record) => ({ requirementId: record.requirementId, ...driveView(record) })))
  add('GET', '/api/requirements/:id/goal', async ({ stores, params }) => {
    const view = await goalViewOf(stores, params.id!)
    return { ...view, goal: await readGoal(stores, params.id!) ?? null }
  })
  add('POST', '/api/requirements/:id/goal/drive', requires('member', '控制目标持续推进', async ({ stores, params, request }) => {
    const id = (await requirement(stores, params.id!)).id
    const input = await body(request)
    const enabled = input.enabled
    if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值')
    const reason = optionalString(input.reason, 'reason')
    const action = !enabled ? 'pause' : (await readGoalDrive(stores, id))?.enabled ? 'resume' : 'enable'
    const record = await goalCall(() => switchGoalDrive(stores, id, { action, ...(reason === undefined ? {} : { note: reason }) }, actor(request, stores)))
    await catalog.onGoalDriveWake?.(stores.projectDir, id)
    return driveView(record)
  }))
  add('GET', '/api/requirements/:id/goal/checkpoints', async ({ stores, params }) => {
    await requirement(stores, params.id!)
    return listCheckpoints(stores, params.id!)
  })
  add('PATCH', '/api/requirements/:id/goal', requires('member', '修改需求目标', async ({ stores, params, request }) => {
    await requirement(stores, params.id!)
    const input = parseGoalUpdate(await body(request))
    await goalCall(() => updateGoal(stores, params.id!, input, actor(request, stores)))
    await catalog.onGoalDriveWake?.(stores.projectDir, params.id!)
    return goalCall(() => goalViewOf(stores, params.id!))
  }))
  add('POST', '/api/requirements/:id/goal/evidence', requires('member', '登记验收证据', async ({ stores, params, request }) => {
    await requirement(stores, params.id!)
    const input = parseGoalEvidence(await body(request))
    await goalCall(() => checkEvidence(stores, params.id!, input, actor(request, stores)))
    await catalog.onGoalDriveWake?.(stores.projectDir, params.id!)
    return goalCall(() => goalViewOf(stores, params.id!))
  }))
  add('POST', '/api/requirements/:id/goal/accept', requires('member', '确认交付验收', async ({ stores, params, request }) => {
    await requirement(stores, params.id!)
    const input = parseGoalAccept(await body(request))
    await goalCall(() => acceptGoal(stores, params.id!, input, actor(request, stores)))
    await catalog.onGoalDriveWake?.(stores.projectDir, params.id!)
    return goalCall(() => goalViewOf(stores, params.id!))
  }))
  add('POST', '/api/requirements/:id/goal/reopen', requires('member', '撤销交付验收', async ({ stores, params, request }) => {
    await requirement(stores, params.id!)
    const input = await body(request, true)
    const expectedVersion = versionOf(input.expectedVersion, 'expectedVersion')
    await goalCall(() => reopenGoal(stores, params.id!, actor(request, stores), expectedVersion))
    await catalog.onGoalDriveWake?.(stores.projectDir, params.id!)
    return goalCall(() => goalViewOf(stores, params.id!))
  }))
  // 持续推进控制：只能由人开启/暂停/恢复；Agent 不能取消人的暂停。读请求 GET 不写盘。
  add('PATCH', '/api/requirements/:id/goal/drive', requires('member', '控制目标持续推进', async ({ stores, params, request }) => {
    await requirement(stores, params.id!)
    const input = await body(request)
    const action = text(input.action, 'action')
    if (!['enable', 'pause', 'resume'].includes(action)) throw new HttpError(400, 'action 必须是 enable、pause 或 resume')
    const expectedVersion = versionOf(input.expectedVersion, 'expectedVersion', false, true)
    const note = optionalString(input.note, 'note')
    await goalCall(() => switchGoalDrive(stores, params.id!, {
      action: action as GoalDriveAction,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      ...(note === undefined ? {} : { note }),
    }, actor(request, stores)))
    await catalog.onGoalDriveWake?.(stores.projectDir, params.id!)
    return goalCall(() => goalViewOf(stores, params.id!))
  }))
}
