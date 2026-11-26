import type { ArtifactRecord, ArtifactVersion } from '../types.js'
import type { Actor, Requirement, RequirementStatus, RunState } from '../types.js'
import type { ProjectStores } from '../interfaces.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { assertArtifactPath } from '../store/paths.js'
import { createGoalIfAbsent, GoalValidationError, GoalVersionConflictError, mutateGoal, readGoal } from './store.js'
import { createGoalDrive, driveView, fulfilledDriveView, readGoalDrive, recordCheckedGoalProof, resumeGoalDriveOnReopen, stopGoalDriveOnAccept, type GoalDriveView } from './drive.js'
import { deriveRequirementState } from '../insights/requirement.js'
import type {
  GoalAcceptInput,
  GoalContext,
  GoalCriterion,
  GoalCriterionStatus,
  GoalEvidence,
  GoalEvidenceInput,
  GoalProgressInput,
  GoalStatus,
  GoalUpdateInput,
  RequirementGoal,
  RequirementGoalView,
} from './types.js'

const MAX_CRITERIA = 20
const MAX_TEXT = 500
const REQUIRED = '完成目标：'
const CHECKLIST = /^(?:[-*+]|\d+[.)])\s+\[( |x|X)\]\s+(.+)$/
const BULLET = /^(?:[-*+]|\d+[.)])\s+(.+)$/
const ACCEPTANCE_HEADING = /^(?:#{1,6}\s*)?(?:验收标准|验收清单|验收条件|acceptance(?:\s+criteria)?|definition\s+of\s+done)\s*[:：]?\s*$/i
const GOAL_LINE = /^(?:目标|goal)\s*[:：]\s*(.+)$/i
const AC_LINE = /^(?:AC[-\s]?\d+|验收(?:项)?\s*\d*)\s*[:：]\s*(.+)$/i

export const criteriaHash = (criteria: GoalCriterion[]): string =>
  sha256(canonicalJson(criteria.map(({ id, text, required }) => ({ id, text, required }))))

/**
 * 目标定义指纹：只覆盖 objective 与验收项 id/text/required。
 * nextAction、blocker、证据、验收状态等进展变化不改变定义，不能误中止持续推进回合。
 */
export function goalDefinitionHash(goal: Pick<GoalContext, 'objective' | 'criteria'>): string {
  return sha256(canonicalJson({
    objective: goal.objective,
    criteria: goal.criteria.map(({ id, text, required }) => ({ id, text, required })),
  }))
}

export function objectiveOf(requirement: Requirement): string {
  const lines = (requirement.description ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (const line of lines) {
    const goal = line.match(GOAL_LINE)
    if (goal?.[1]?.trim()) return goal[1].trim().slice(0, MAX_TEXT)
  }
  return (lines[0] ?? requirement.title).slice(0, MAX_TEXT)
}

/** 只从描述里的显式清单/验收段解析，不猜"已经完成"：勾选状态一律从 pending 开始。 */
export function parseCriteria(description?: string): Array<{ text: string; required: boolean }> {
  const lines = (description ?? '').split(/\r?\n/)
  const found: Array<{ text: string; required: boolean }> = []
  let inAcceptance = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const checklist = line.match(CHECKLIST)
    if (checklist?.[2]?.trim()) {
      found.push({ text: checklist[2].trim(), required: true })
      continue
    }
    if (ACCEPTANCE_HEADING.test(line)) { inAcceptance = true; continue }
    if (/^#{1,6}\s+/.test(line)) { inAcceptance = false; continue }
    const ac = line.match(AC_LINE)
    if (ac?.[1]?.trim()) { found.push({ text: ac[1].trim(), required: true }); continue }
    if (inAcceptance) {
      const bullet = line.match(BULLET)
      if (bullet?.[1]?.trim()) found.push({ text: bullet[1].trim(), required: true })
    }
  }
  const unique = [...new Map(found.map((item) => [item.text, item])).values()].slice(0, MAX_CRITERIA)
  return unique.map((item) => ({ ...item, text: item.text.slice(0, MAX_TEXT) }))
}

function criterionId(index: number, taken: Set<string>): string {
  let next = index + 1
  while (taken.has(`AC-${next}`)) next++
  const id = `AC-${next}`
  taken.add(id)
  return id
}

export interface BuildGoalOptions {
  source?: RequirementGoal['source']
  objective?: string
  criteria?: Array<{ text: string; required?: boolean }>
  primaryWorkflow?: string
  /** 人明确选过流程时才是 true；自动默认流程只是候选，不能冒充人工确认。 */
  primaryConfirmed?: boolean
  actor?: Actor
}

export function buildGoal(requirement: Requirement, options: BuildGoalOptions = {}): RequirementGoal {
  const objective = (options.objective ?? objectiveOf(requirement)).trim().slice(0, MAX_TEXT)
  const parsed = options.criteria?.length ? options.criteria : parseCriteria(requirement.description)
  const taken = new Set<string>()
  const criteria: GoalCriterion[] = (parsed.length ? parsed : [{ text: `${REQUIRED}${objective}`, required: true }]).slice(0, MAX_CRITERIA).map((item, index) => ({
    id: criterionId(index, taken),
    text: item.text.trim().slice(0, MAX_TEXT),
    required: item.required !== false,
    status: 'pending',
    evidence: [],
  }))
  const now = new Date().toISOString()
  const primaryWorkflow = options.primaryWorkflow
    ? {
        workflowId: options.primaryWorkflow,
        source: options.primaryConfirmed ? ('human' as const) : ('default' as const),
        confirmed: options.primaryConfirmed === true,
        ...(options.primaryConfirmed ? { selectedBy: options.actor, selectedAt: now } : {}),
      }
    : undefined
  const goal: RequirementGoal = {
    requirementId: requirement.id,
    version: 0,
    objective,
    criteria,
    status: 'active',
    nextAction: '确认目标与验收标准，然后启动或继续运行',
    ...(primaryWorkflow ? { primaryWorkflow } : {}),
    source: options.source ?? 'initialized',
    createdAt: now,
    updatedAt: now,
  }
  goal.status = reconcileGoalStatus(goal)
  return goal
}

export function initializeGoal(stores: ProjectStores, requirement: Requirement, options: BuildGoalOptions = {}): Promise<RequirementGoal> {
  return createGoalIfAbsent(stores, requirement.id, () => buildGoal(requirement, options))
}

export function reconcileGoalStatus(goal: Pick<RequirementGoal, 'criteria' | 'blocker' | 'acceptance'>): GoalStatus {
  if (goal.acceptance && goal.acceptance.criteriaHash === criteriaHash(goal.criteria)) return 'accepted'
  if (goal.blocker?.trim()) return 'blocked'
  if (requiredMet(goal.criteria)) return 'awaiting_acceptance'
  return 'active'
}

function requiredMet(criteria: GoalCriterion[]): boolean {
  return criteria.filter((item) => item.required).every((item) => item.status === 'met' && item.evidence.length > 0)
}

export function completionOf(criteria: GoalCriterion[]): { met: number; total: number; percent: number } {
  const required = criteria.filter((item) => item.required)
  const met = required.filter((item) => item.status === 'met' && item.evidence.length > 0).length
  return { met, total: required.length, percent: required.length ? Math.round((met / required.length) * 100) : 0 }
}

export function legacyView(requirement: Requirement, drive?: GoalDriveView): RequirementGoalView {
  return {
    requirementId: requirement.id,
    version: 0,
    objective: objectiveOf(requirement),
    criteria: [],
    status: requirement.status === 'blocked' ? 'blocked' : 'active',
    nextAction: '人工确认目标与验收标准',
    source: 'legacy',
    createdAt: requirement.createdAt,
    updatedAt: requirement.updatedAt,
    legacy: true,
    completion: { met: 0, total: 0, percent: 0 },
    awaitingAcceptance: false,
    evidenceIssues: [],
    humanConfirmedPrimary: false,
    drive: drive ?? driveView(),
  }
}

export interface EvidenceInspection {
  issues: string[]
  invalid: Set<string>
}

/**
 * 有效视图：证据指向的产物版本/运行一旦失效，对应验收项就不算完成，已接受的交付也不能继续显示为已交付。
 * 只在读模型里降级，不改写磁盘上的目标；人重新登记有效证据后自然恢复。
 */
export function goalView(goal: RequirementGoal, requirement?: Requirement, inspection?: EvidenceInspection, drive?: GoalDriveView): RequirementGoalView {
  if (!goal) return legacyView(requirement!, drive)
  const invalid = inspection?.invalid ?? new Set<string>()
  const issues = inspection?.issues ?? []
  const criteria = goal.criteria.map((criterion) => invalid.has(criterion.id) ? { ...criterion, status: 'unmet' as GoalCriterionStatus } : criterion)
  const acceptanceValid = Boolean(goal.acceptance && goal.acceptance.criteriaHash === criteriaHash(goal.criteria) && !issues.length)
  const status: GoalStatus = acceptanceValid
    ? 'accepted'
    : reconcileGoalStatus({ ...goal, criteria, acceptance: undefined })
  const completion = completionOf(criteria)
  return {
    ...goal,
    criteria,
    status,
    legacy: false,
    completion,
    awaitingAcceptance: status === 'awaiting_acceptance',
    evidenceIssues: issues,
    humanConfirmedPrimary: goal.primaryWorkflow?.source === 'human' && goal.primaryWorkflow.confirmed === true,
    drive: completion.total > 0 && completion.met === completion.total ? fulfilledDriveView(drive ?? driveView()) : drive ?? driveView(),
  }
}

/** 读模型用：目标不存在时给 legacy 视图；存在时再核一遍证据是否仍指向有效产物版本和同一需求的成功运行。 */
export async function readGoalView(stores: ProjectStores, requirement: Requirement): Promise<RequirementGoalView> {
  const [goal, drive] = await Promise.all([readGoal(stores, requirement.id), readGoalDrive(stores, requirement.id)])
  if (!goal) return legacyView(requirement, driveView(drive))
  return goalView(goal, requirement, await inspectEvidence(stores, requirement.id, goal), driveView(drive))
}

async function inspectEvidence(stores: ProjectStores, requirementId: string, goal: RequirementGoal): Promise<EvidenceInspection> {
  const artifacts = await stores.workspaces.listArtifacts(requirementId)
  const runs = new Map<string, Awaited<ReturnType<ProjectStores['runs']['get']>> | undefined>()
  const issues: string[] = []
  const invalid = new Set<string>()
  for (const criterion of goal.criteria) {
    for (const evidence of criterion.evidence) {
      const fail = (message: string) => {
        if (!invalid.has(criterion.id)) issues.push(message)
        invalid.add(criterion.id)
      }
      const record = artifacts.find((item) => item.path === evidence.path)
      // 撤回版本是当前版本时，产物已经没有可用内容；旧版本不能再当作现在的证据。
      if (!record || record.versions.at(-1)?.sha256 === '') {
        fail(`${criterion.id} 的证据 ${evidence.path} 已撤回或不存在`)
        continue
      }
      const version = record.versions.find((item) => item.version === evidence.version)
      if (!record || !version || version.sha256 === '' || version.sha256 !== evidence.sha256) {
        fail(`${criterion.id} 的证据 ${evidence.path} v${evidence.version} 已失效`)
        continue
      }
      // 清单还在但对象内容缺失/被替换时，不能再算可核验的证据。
      let content: Buffer | undefined
      try {
        content = await stores.workspaces.readArtifact({ workspace: requirementId, path: evidence.path, version: evidence.version })
      } catch (error) {
        fail(`${criterion.id} 的证据 ${evidence.path} v${evidence.version} 内容无法读取（${error instanceof Error ? error.message : String(error)}）`)
        continue
      }
      if (!content || sha256(content) !== evidence.sha256) {
        fail(`${criterion.id} 的证据 ${evidence.path} v${evidence.version} 内容缺失或哈希不一致`)
        continue
      }
      if (version.producedBy?.runId && evidence.runId !== version.producedBy.runId) {
        fail(`${criterion.id} 的证据运行与产物版本不一致（${evidence.path} v${evidence.version} 由 ${version.producedBy.runId} 产出）`)
        continue
      }
      if (evidence.by.type === 'agent' && !evidence.runId) {
        fail(`${criterion.id} 的 Agent 证据缺少产出运行`)
        continue
      }
      if (!evidence.runId) continue
      if (!runs.has(evidence.runId)) runs.set(evidence.runId, await stores.runs.get(evidence.runId))
      const run = runs.get(evidence.runId)
      if (!run || run.requirementId !== requirementId) {
        fail(`${criterion.id} 的证据运行 ${evidence.runId} 不属于这个需求`)
        continue
      }
      if (run.status !== 'succeeded') fail(`${criterion.id} 的证据运行 ${evidence.runId} 不是成功状态`)
      // 加固前登记的 Agent 证据可能没有 __goal 或目标已漂移：读模型同样降级，人工证据不受此限。
      if (evidence.by.type === 'agent') {
        try {
          validateProducerGoal(run, goal, criterion, criterion.id)
        } catch (error) {
          fail(`${criterion.id} 的 Agent 证据缺少当前目标溯源：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
  return { issues, invalid }
}

export async function updateGoal(stores: ProjectStores, id: string, input: GoalUpdateInput, actor: Actor): Promise<RequirementGoal> {
  if (actor.type !== 'human') throw new GoalValidationError('目标只能由人修改；Agent 可以提交证据，但不能改目标')
  const requirement = await stores.workspaces.getRequirement(id)
  if (!requirement) throw new GoalValidationError(`需求不存在：${id}`)
  // 首次建立时不在锁外预写默认目标：expectedVersion=0 表示"期望不存在"，默认值只在同一把锁里补，
  // 否则先写 v1 再拿 v0 校验必然 409，人第一次保存目标永远失败。
  const { goal, value: createdFromAbsent } = await mutateGoal(stores, id, input.expectedVersion, (current) => {
    const base = current ?? buildGoal(requirement)
    const objective = input.objective === undefined ? base.objective : input.objective.trim()
    if (!objective) throw new GoalValidationError('目标不能为空')
    if (objective.length > MAX_TEXT) throw new GoalValidationError(`目标不能超过 ${MAX_TEXT} 字`)
    const objectiveChanged = objective !== base.objective
    let criteria = base.criteria
    if (input.criteria !== undefined) {
      if (!input.criteria.length) throw new GoalValidationError('验收清单至少需要一项')
      if (input.criteria.length > MAX_CRITERIA) throw new GoalValidationError(`验收清单最多 ${MAX_CRITERIA} 项`)
      const previous = new Map(base.criteria.map((item) => [item.id, item]))
      // 只占住这次仍然保留的 id；被删掉的 id 可以重新使用，新项也不能和保留项撞 id。
      const taken = new Set(input.criteria.flatMap((item) => (item.id ? [item.id] : [])))
      const seen = new Set<string>()
      criteria = input.criteria.map((item, index) => {
        const text = item.text?.trim()
        if (!text) throw new GoalValidationError(`验收项 ${index + 1} 不能为空`)
        if (text.length > MAX_TEXT) throw new GoalValidationError(`验收项不能超过 ${MAX_TEXT} 字`)
        if (item.id) {
          if (seen.has(item.id)) throw new GoalValidationError(`验收项 ${item.id} 重复；每项 id 必须唯一`)
          seen.add(item.id)
          const existing = previous.get(item.id)
          if (!existing) throw new GoalValidationError(`验收项 ${item.id} 不存在，请刷新后重试`)
          if (existing.text === text && !objectiveChanged) return { ...existing, required: item.required !== false }
          // 文本变了或目标变了，旧证据不再证明新的验收项；保留 id 但清空状态和证据。
          return { id: existing.id, text, required: item.required !== false, status: 'pending' as GoalCriterionStatus, evidence: [] }
        }
        return { id: criterionId(index, taken), text, required: item.required !== false, status: 'pending' as GoalCriterionStatus, evidence: [] }
      })
      if (!criteria.some((item) => item.required)) throw new GoalValidationError('至少需要一项必选验收项')
    } else if (objectiveChanged) {
      // 目标换了，同一句通用验收项也不能把旧产品的证据带进新目标。
      criteria = base.criteria.map((item) => ({ ...item, status: 'pending' as GoalCriterionStatus, evidence: [] }))
    }
    const blocker = input.blocker === undefined ? base.blocker : input.blocker === null ? undefined : input.blocker.trim() || undefined
    const nextAction = input.nextAction === undefined ? base.nextAction : input.nextAction === null ? undefined : input.nextAction.trim() || undefined
    let primaryWorkflow = base.primaryWorkflow
    if (input.primaryWorkflow !== undefined) {
      if (input.primaryWorkflow === null) primaryWorkflow = undefined
      else {
        const workflowId = input.primaryWorkflow.trim()
        if (!workflowId) throw new GoalValidationError('主流程 ID 不能为空')
        primaryWorkflow = { workflowId, source: 'human', confirmed: true, selectedBy: actor, selectedAt: new Date().toISOString() }
      }
    }
    const changedCriteria = criteriaHash(criteria) !== criteriaHash(base.criteria) || objectiveChanged
    const acceptance = changedCriteria ? undefined : base.acceptance
    const next: RequirementGoal = { ...base, objective, criteria, blocker, nextAction, primaryWorkflow, acceptance }
    next.status = reconcileGoalStatus(next)
    return { goal: next, value: current === undefined }
  })
  await syncRequirementStatus(stores, id)
  // 人首次建立目标时开启持续推进；历史目标或已经存在（可能已被人暂停）的控制记录不因普通编辑改变。
  if (createdFromAbsent === true && actor.type === 'human') {
    await createGoalDrive(stores, id, { enabled: true, actor, reason: '人建立目标后开启持续推进' })
  } else {
    // 接受后目标又被改回未完成：只恢复接受前明确开启过的推进；人主动暂停的保持暂停。
    await resumeGoalDriveIfIncomplete(stores, id)
  }
  return goal
}

async function artifactVersion(stores: ProjectStores, requirementId: string, path: string, version: number): Promise<{ record: ArtifactRecord; version: ArtifactVersion }> {
  const artifactPath = assertArtifactPath(path)
  if (!Number.isInteger(version) || version < 1) throw new GoalValidationError('证据版本必须是正整数')
  const artifacts = await stores.workspaces.listArtifacts(requirementId)
  const record = artifacts.find((item) => item.path === artifactPath)
  if (!record) throw new GoalValidationError(`证据产物或版本不存在：${artifactPath} v${version}`)
  if (record.versions.at(-1)?.sha256 === '') throw new GoalValidationError(`证据产物已撤回：${artifactPath}；请先重新产出再登记`)
  const found = record.versions.find((item) => item.version === version)
  if (!found) throw new GoalValidationError(`证据产物或版本不存在：${artifactPath} v${version}`)
  if (found.sha256 === '') throw new GoalValidationError(`证据产物版本已撤回：${artifactPath} v${version}`)
  // 登记时就必须能读到对象内容且与清单哈希一致；只剩清单元数据不算可核验的证据。
  let content: Buffer | undefined
  try {
    content = await stores.workspaces.readArtifact({ workspace: requirementId, path: artifactPath, version })
  } catch (error) {
    throw new GoalValidationError(`证据产物内容无法读取：${artifactPath} v${version}（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (!content || sha256(content) !== found.sha256)
    throw new GoalValidationError(`证据产物内容缺失或与版本哈希不一致：${artifactPath} v${version}`)
  return { record, version: found }
}

async function validateRun(stores: ProjectStores, requirementId: string, runId: string): Promise<RunState> {
  const run = await stores.runs.get(runId)
  if (!run || run.requirementId !== requirementId) throw new GoalValidationError(`证据运行不属于这个需求：${runId}`)
  if (run.status !== 'succeeded') throw new GoalValidationError(`证据运行尚未成功完成：${runId}（${run.status}）`)
  return run
}

/**
 * Agent 证据必须来自目标与当前一致的运行：目标改过之后，旧运行产出的同一个文件不能再借新版本登记。
 * 只比较目标文案和验收项定义，允许版本号/进度变化；旧运行没有目标快照时保留兼容，人工确认不受此限。
 */
function validateProducerGoal(run: RunState, goal: RequirementGoal, criterion: GoalCriterion, criterionId: string): void {
  const raw = run.args?.__goal
  // 旧运行没有目标快照时不能默认放行：否则旧调研产物可以冒充新目标的验证证据。人工确认复用不受此限制。
  if (!raw || typeof raw !== 'object')
    throw new GoalValidationError(`证据运行未绑定当前目标，请用当前目标重新产出证据：${run.runId}`)
  const snapshot = raw as Partial<GoalContext>
  if (typeof snapshot.objective !== 'string' || snapshot.objective !== goal.objective)
    throw new GoalValidationError(`证据运行的目标与当前目标不一致：${run.runId}；请用当前目标重新产出证据`)
  const declared = Array.isArray(snapshot.criteria) ? snapshot.criteria.find((item) => item?.id === criterionId) : undefined
  if (!declared) throw new GoalValidationError(`证据运行的目标快照不包含验收项 ${criterionId}：${run.runId}`)
  if (declared.text !== criterion.text || declared.required !== criterion.required)
    throw new GoalValidationError(`验收项 ${criterionId} 的定义已在证据运行之后变化，请用当前目标重新产出证据`)
  const declaredIds = Array.isArray(run.args.goalCriterionIds)
    ? run.args.goalCriterionIds.filter((id): id is string => typeof id === 'string')
    : []
  if (declaredIds.length && !declaredIds.includes(criterionId))
    throw new GoalValidationError(`证据运行没有声明验收项 ${criterionId}：${run.runId}`)
}

/** 证据必须由它声称的那次运行产出：不能拿旧输入文档搭上任意一次成功运行。 */
function evidenceRun(actor: Actor, producer: string | undefined, requested: string | undefined): string | undefined {
  if (producer && requested && requested !== producer) throw new GoalValidationError(`证据运行 ${requested} 与产物版本的产出运行 ${producer} 不一致`)
  if (actor.type !== 'human' && !producer) throw new GoalValidationError('Agent 提交证据必须来自产物版本的产出运行')
  return requested ?? producer
}

export async function checkEvidence(stores: ProjectStores, id: string, input: GoalEvidenceInput, actor: Actor): Promise<RequirementGoal> {
  const requirement = await stores.workspaces.getRequirement(id)
  if (!requirement) throw new GoalValidationError(`需求不存在：${id}`)
  const { version } = await artifactVersion(stores, id, input.path, input.version)
  const runId = evidenceRun(actor, version.producedBy?.runId, input.runId)
  const producerRun = runId ? await validateRun(stores, id, runId) : undefined
  await initializeGoal(stores, requirement)
  const evidence: GoalEvidence = {
    path: input.path,
    version: input.version,
    sha256: version.sha256,
    ...(runId ? { runId } : {}),
    at: new Date().toISOString(),
    by: actor,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
  }
  const { goal } = await mutateGoal(stores, id, input.expectedVersion, (current) => {
    if (!current) throw new GoalVersionConflictError('目标还没有建立，请刷新后重试')
    const index = current.criteria.findIndex((item) => item.id === input.criterionId)
    if (index < 0) throw new GoalValidationError(`验收项不存在：${input.criterionId}`)
    const criteria = structuredClone(current.criteria)
    const criterion = criteria[index]!
    if (producerRun && actor.type !== 'human') validateProducerGoal(producerRun, current, criterion, input.criterionId)
    const duplicate = criterion.evidence.some((item) => item.path === evidence.path && item.version === evidence.version && item.runId === evidence.runId)
    if (!duplicate) criterion.evidence.push(evidence)
    criterion.status = 'met'
    criterion.updatedAt = evidence.at
    const next: RequirementGoal = { ...current, criteria, acceptance: undefined }
    next.status = reconcileGoalStatus(next)
    return { goal: next }
  })
  await syncRequirementStatus(stores, id)
  await recordCheckedGoalProof(stores, id, input.criterionId, evidence)
  return goal
}

/**
 * Lead 的受控进展登记：只补证据和下一步，不能改目标/验收项/阻塞，也不能接受交付。
 * 默认只登记证据/下一步，保留验收项原状态，不能把 pending 自动改成 met；
 * complete:true 必须带可核验证据并明确声称整项完成；complete:false 必须带 criterionId 和明确 note，
 * 把误标的项恢复 pending。已验收目标必须先由人 reopen，Agent 不能借 progress 撤销人工验收。
 */
export async function recordGoalProgress(stores: ProjectStores, id: string, input: GoalProgressInput, actor: Actor): Promise<RequirementGoal> {
  const requirement = await stores.workspaces.getRequirement(id)
  if (!requirement) throw new GoalValidationError(`需求不存在：${id}`)
  const complete = input.complete
  if (complete !== undefined && typeof complete !== 'boolean') throw new GoalValidationError('complete 只能是 true 或 false')
  const note = input.note?.trim()
  const hasEvidence = input.path !== undefined || input.version !== undefined
  if (hasEvidence && (!input.criterionId || input.path === undefined || input.version === undefined)) {
    throw new GoalValidationError('登记证据需要同时提供 criterionId、path 和 version')
  }
  if (complete === true && (!input.criterionId || input.path === undefined || input.version === undefined)) {
    throw new GoalValidationError('标记验收项完成必须同时提供 criterionId、path 和 version；不能用进展登记代替证据')
  }
  if (complete === false && (!input.criterionId || !note)) {
    throw new GoalValidationError('把验收项恢复为未完成需要同时提供 criterionId 和明确的 note')
  }
  if (!hasEvidence && input.nextAction === undefined && complete === undefined) throw new GoalValidationError('进展至少需要证据、下一步或明确的完成声明')
  let evidence: GoalEvidence | undefined
  let producerRun: RunState | undefined
  if (hasEvidence) {
    const { version } = await artifactVersion(stores, id, input.path!, input.version!)
    const runId = evidenceRun(actor, version.producedBy?.runId, input.runId)
    producerRun = runId ? await validateRun(stores, id, runId) : undefined
    evidence = {
      path: input.path!,
      version: input.version!,
      sha256: version.sha256,
      ...(runId ? { runId } : {}),
      at: new Date().toISOString(),
      by: actor,
      ...(note ? { note } : {}),
    }
  }
  await initializeGoal(stores, requirement)
  const { goal } = await mutateGoal(stores, id, input.expectedVersion, (current) => {
    if (!current) throw new GoalVersionConflictError('目标还没有建立，请刷新后重试')
    // 验收状态是人的决定：Agent 可以补证据，但改完成状态前必须由人显式 reopen。
    const accepted = current.status === 'accepted'
      || (current.acceptance !== undefined && current.acceptance.criteriaHash === criteriaHash(current.criteria))
    if (accepted && complete !== undefined) {
      throw new GoalValidationError('目标已被人工验收；要修改验收项完成状态，请先由人撤销验收（goal.reopen）')
    }
    let criteria = current.criteria
    if (evidence || complete === false) {
      const index = current.criteria.findIndex((item) => item.id === input.criterionId)
      if (index < 0) throw new GoalValidationError(`验收项不存在：${input.criterionId}`)
      criteria = structuredClone(current.criteria)
      const criterion = criteria[index]!
      if (producerRun && actor.type !== 'human') validateProducerGoal(producerRun, current, criterion, input.criterionId!)
      if (evidence) {
        const duplicate = criterion.evidence.some((item) => item.path === evidence!.path && item.version === evidence!.version && item.runId === evidence!.runId)
        if (!duplicate) criterion.evidence.push(evidence)
        criterion.updatedAt = evidence.at
      }
      // 缺省 complete 只登记证据，不能替人断言整项完成。
      if (complete === true) criterion.status = 'met'
      if (complete === false) {
        criterion.status = 'pending'
        criterion.updatedAt = evidence?.at ?? new Date().toISOString()
        criterion.note = note
      }
    }
    const nextAction = input.nextAction === undefined ? current.nextAction : input.nextAction === null ? undefined : input.nextAction.trim() || undefined
    const next: RequirementGoal = { ...current, criteria, nextAction }
    next.status = reconcileGoalStatus(next)
    return { goal: next }
  })
  await syncRequirementStatus(stores, id)
  if (complete === true && evidence) await recordCheckedGoalProof(stores, id, input.criterionId!, evidence)
  return goal
}

export async function acceptGoal(stores: ProjectStores, id: string, input: GoalAcceptInput, actor: Actor): Promise<RequirementGoal> {
  if (actor.type !== 'human') throw new GoalValidationError('交付验收必须由人确认；Agent 不能替人接受')
  if (!Number.isInteger(input.expectedVersion)) throw new GoalValidationError('接受交付必须带上当前目标版本（expectedVersion），避免接受旧视图')
  const { goal: accepted } = await mutateGoal(stores, id, input.expectedVersion, async (current) => {
    if (!current) throw new GoalVersionConflictError('目标还没有建立，请刷新后重试')
    if (current.status === 'blocked' || current.blocker?.trim()) throw new GoalValidationError('目标处于阻塞状态，不能接受交付；先解除阻塞或重新确认目标')
    const hash = criteriaHash(current.criteria)
    if (input.criteriaHash && input.criteriaHash !== hash) throw new GoalVersionConflictError('验收清单已变化，请刷新后重新确认')
    if (!requiredMet(current.criteria)) throw new GoalValidationError('还有必选验收项没有有效证据，不能接受交付')
    const inspection = await inspectEvidence(stores, id, current)
    if (inspection.issues.length) throw new GoalValidationError(`验收证据已失效：${inspection.issues.join('；')}`)
    const next: RequirementGoal = { ...current, acceptance: { by: actor, at: new Date().toISOString(), note: input.note?.trim() || undefined, version: current.version, criteriaHash: hash } }
    next.status = 'accepted'
    return { goal: next }
  })
  await syncRequirementStatus(stores, id)
  // 接受交付后持续推进自动停止；若之前是开启状态，reopen 只恢复这次明确授权过的推进意图。
  await stopGoalDriveOnAccept(stores, id, actor)
  return accepted
}

/** 人撤销验收（例如发现交付不完整）：目标回到进行中，证据保留。 */
export async function reopenGoal(stores: ProjectStores, id: string, actor: Actor, expectedVersion?: number): Promise<RequirementGoal> {
  if (actor.type !== 'human') throw new GoalValidationError('只有人能撤销验收')
  const { goal } = await mutateGoal(stores, id, expectedVersion, (current) => {
    if (!current) throw new GoalVersionConflictError('目标还没有建立，请刷新后重试')
    const next: RequirementGoal = { ...current, acceptance: undefined }
    next.status = reconcileGoalStatus(next)
    return { goal: next }
  })
  await syncRequirementStatus(stores, id)
  // 撤销验收只恢复接受前明确开启过的推进；人主动暂停的保持暂停。
  await resumeGoalDriveOnReopen(stores, id)
  return goal
}

/**
 * 目标被接受后 driver 会停止；如果之后目标被改回未完成、或验收证据失效（有效视图不再是 accepted），
 * 只恢复接受前明确开启过的推进（autoResumeOnReopen）。人主动暂停/停止的保持原样，普通编辑不能抹掉人的暂停。
 * 返回是否真的恢复了推进。
 */
export async function resumeGoalDriveIfIncomplete(stores: ProjectStores, id: string): Promise<boolean> {
  const record = await readGoalDrive(stores, id)
  if (!record || record.enabled || record.phase !== 'stopped' || record.autoResumeOnReopen !== true) return false
  const requirement = await stores.workspaces.getRequirement(id)
  if (!requirement || requirement.status === 'archived') return false
  const goal = await readGoalView(stores, requirement)
  if (goal.status === 'accepted') return false
  await resumeGoalDriveOnReopen(stores, id)
  // 恢复推进时同步需求状态：证据失效/目标改回未完成后不能继续显示 delivered。
  await syncRequirementStatus(stores, id)
  return true
}

/**
 * 工作流成功、任务完成都不能把需求变成 delivered；只有目标被人工接受才算交付。
 * 持久目标（非 legacy）以目标状态和持续推进控制为准：可自主修复的运行失败不再把需求永久钉在 blocked。
 * legacy 目标（没有目标文件）保持原口径，draft 也只在明确未启动/暂停时保留。
 */
export function requirementStatus(goal: RequirementGoal | RequirementGoalView | undefined, base: RequirementStatus, drive?: GoalDriveView): RequirementStatus {
  if (base === 'archived') return 'archived'
  if (goal?.status === 'accepted') return 'delivered'
  const persistent = goal !== undefined && !('legacy' in goal && goal.legacy)
  const driveView_ = drive ?? (goal && 'drive' in goal ? goal.drive : undefined)
  if (goal?.status === 'blocked') return 'blocked'
  if (!persistent && base === 'blocked') return 'blocked'
  // 旧版本按"最后一次运行成功"写下的 delivered 没有目标验收，不再静默保留。
  if (base === 'delivered') return 'active'
  if (base === 'draft') {
    if (!persistent) return 'draft'
    // 人明确 start:false / 暂停的持续推进保持 draft；已开启或首次建立的目标不长期显示 draft。
    if (driveView_ && !driveView_.enabled) return 'draft'
    return 'active'
  }
  return 'active'
}

export async function syncRequirementStatus(stores: ProjectStores, id: string, base?: RequirementStatus): Promise<Requirement | undefined> {
  const requirement = await stores.workspaces.getRequirement(id)
  if (!requirement) return undefined
  if (requirement.status === 'archived') return requirement
  // 用有效视图：证据失效时 accepted 目标不能再把需求算成 delivered。
  const goal = await readGoalView(stores, requirement)
  const effectiveBase = base ?? (requirement.status === 'blocked' ? await baseFromLatestRun(stores, id) : requirement.status)
  const status = requirementStatus(goal, effectiveBase)
  if (status === requirement.status) return requirement
  return stores.workspaces.updateRequirement(id, { status })
}

/**
 * 解除目标阻塞后，需求上遗留的 raw blocked 不能永久保留：
 * 只有最近一次非 Lead / 非任务运行仍然失败/取消/有阻塞节点时才算真实阻塞。
 */
async function baseFromLatestRun(stores: ProjectStores, id: string): Promise<RequirementStatus> {
  const latest = (await stores.runs.list({ requirementId: id }))
    .filter((run) => run.workflowId !== 'lead' && run.kind !== 'task' && !run.workflowId.startsWith('task:'))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId)).at(-1)
  if (!latest) return 'active'
  const snapshot = await stores.runs.getWorkflow(latest.runId)
  return snapshot ? deriveRequirementState(snapshot, latest).status : 'active'
}

/** 运行结束时调用：只按目标状态收敛需求状态，不把运行成功当成交付。 */
export async function applyGoalStatus(stores: ProjectStores, id: string, base: RequirementStatus): Promise<RequirementStatus> {
  const requirement = await stores.workspaces.getRequirement(id)
  if (!requirement) return base
  const goal = await readGoalView(stores, requirement)
  const status = requirementStatus(goal, base)
  if (status !== base) await syncRequirementStatus(stores, id, base)
  return status
}

export async function goalContext(stores: ProjectStores, requirementId: string): Promise<GoalContext> {
  const requirement = await stores.workspaces.getRequirement(requirementId)
  if (!requirement) throw new Error(`需求不存在：${requirementId}`)
  const goal = await readGoal(stores, requirementId)
  if (!goal) {
    return {
      requirementId,
      version: 0,
      objective: objectiveOf(requirement),
      status: requirement.status === 'blocked' ? 'blocked' : 'active',
      criteria: [],
      nextAction: '人工确认目标与验收标准',
      legacy: true,
    }
  }
  return {
    requirementId,
    version: goal.version,
    objective: goal.objective,
    status: goal.status,
    criteria: goal.criteria.map(({ id, text, required, status, evidence }) => ({
      id, text, required, status,
      evidence: evidence.map(({ path, version, runId }) => ({ path, version, ...(runId ? { runId } : {}) })),
    })),
    ...(goal.blocker ? { blocker: goal.blocker } : {}),
    ...(goal.nextAction ? { nextAction: goal.nextAction } : {}),
    ...(goal.primaryWorkflow ? { primaryWorkflow: goal.primaryWorkflow } : {}),
    ...(goal.acceptance ? { acceptance: goal.acceptance } : {}),
    legacy: false,
  }
}

export { GoalValidationError, GoalVersionConflictError }
