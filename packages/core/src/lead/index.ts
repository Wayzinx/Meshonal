import { runLiveness } from '../engine/lease.js'
import { resumeInBackground } from '../engine/resume-background.js'
import { reconcileAssumptions } from '../attention/timebox.js'
import { withTaskReceiptLock } from './receipts.js'
import { assertTaskResendable, checkDelegationHops, TaskResendConflictError } from './delegation.js'
import { startRouted } from '../route/start.js'
import type { StartRunInput } from '../interfaces.js'
import type { LeadAction, LeadPresence, RouteDecision } from '../types.js'
import { createCommandRegistry } from '../commands/index.js'
import type { CommandRegistry, CommandSpec } from '../commands/contracts.js'
import { routeRequirement } from '../route/index.js'
import { snapshotWorkflow } from '../store/snapshot.js'
import { actionSchemas } from './schema.js'
import { recordTaskImpact } from './task-impact.js'
import { findRepeatedAsk, repeatedAskMessage } from './repeat-ask.js'
import type { AttentionItem, Engine } from '../interfaces.js'
import type { Actor, AgentProfile, EventEnvelope, EventPayloads, LeadActionResult, LeadTurn, RoomMessage, RunState, WorkflowDefinition } from '../types.js'
import { stageProgress } from '../insights/graph.js'
import { sha256 } from '../util/hash.js'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { withFileLock } from '../store/file-lock.js'
import { join } from 'node:path'
import { createLeadEngine } from './engine.js'
import { explicitlyAsksSteward, leadContext } from './context.js'
import { requireRole } from '../commands/permissions.js'
import { parseRoleProfile } from '../store/role-profile.js'
import { findHarness, missingHarness } from '../engine/selection.js'
import { roleSources } from '../store/role-sources.js'
import { LEAD_TURN_SCHEMA, validateAction } from './schema.js'
import { taskWorkflow } from './task.js'
import { errorText, LeadTurnError, type LeadRuntimeOptions, type LeadTurnResult, type TaskRunState } from './contracts.js'
import { briefError } from '../util/brief.js'
import { runEndText } from '../engine/chat-events.js'
import { envFailureOf } from '../engine/harness-failure.js'
import { formatResetAt } from '../engine/retry-at.js'
import { goalContext, goalDefinitionHash } from '../goals/service.js'
import { driveView, readGoalDrive } from '../goals/drive.js'
import type { GoalDriverTickInput, GoalDriverTickResult } from '../goals/driver.js'
import { recordRunFinished } from '../goals/follow-up.js'
import { goalTurnBlocker, startsWork } from './goal-turn.js'

export type { LeadRuntimeOptions, LeadTurnResult, TaskRunState, LeadWorkflowAccess, LeadStewardReview } from './contracts.js'
export { taskWorkflow } from './task.js'
export { LeadTurnError } from './contracts.js'
export { assertTaskResendable, TaskResendConflictError } from './delegation.js'
export { DEFAULT_RECEIPT_TIMEOUT_MINUTES, expireTaskReceipts, recoverTaskReceipts } from './receipts.js'
export { settleDeadLeadTurns } from './dead-turns.js'
export { compactLeadNotes, type LeadHandoverResult } from './handover.js'

interface Proposal { requestId: string; workflowId: string; description: string; baseRev: string; source?: string }
const system: Actor = { type: 'system', id: 'lead' }
const finished = (state: RunState) => ['succeeded', 'failed', 'cancelled'].includes(state.status)
const ACTION_LABEL: Partial<Record<LeadActionResult['action'], string>> = { start_run: '启动运行', resume_run: '继续运行', retry_run: '重试运行', cancel_run: '取消运行',
  dispatch_task: '派发任务', request_human: '发起待办', propose_workflow_change: '提议修改流程', update_notes: '更新备忘', command: '完成查询', reply: '回复' }

export function createLeadRuntime(options: LeadRuntimeOptions) {
  const { stores } = options
  const leadSelector = () => findHarness('lead', undefined, { config: stores.config, profiles: options.profiles })
  const selector = leadSelector()
  const author: Actor = { type: 'agent', role: 'lead', harness: selector?.harness ?? '未指定', model: selector?.model }
  const profiles: Record<string, AgentProfile> = { ...options.profiles, lead: { ...options.profiles.lead, role: 'lead', title: 'Lead', description: options.profiles.lead?.description ?? '需求协调与任务派发',
    // 占位：真正用哪个每回合现取，见 turn
    harness: selector ?? { harness: 'mock' }, skills: [], instructions: options.instructions ?? options.profiles.lead?.instructions ?? '你是需求群的 Lead，负责回答状态和派发任务。只输出 LeadTurn，不直接写文件、不替人审批。',
    writeScope: [], allowBash: false } satisfies AgentProfile }
  const currentProfiles = async (): Promise<Record<string, AgentProfile>> => {
    const latest = { ...profiles }
    for (const [role, source] of Object.entries(await roleSources(stores))) {
      if (role === 'lead') continue
      // 与 createEngine 保持一致：空间和插件角色热更新生效，内置只补缺失角色。
      if (source.origin !== 'builtin' || !latest[role]) latest[role] = parseRoleProfile(source.markdown, role)
    }
    return latest
  }
  const queues = new Map<string, Promise<unknown>>()
  const jobs = new Set<Promise<unknown>>()
  const activeJobs = new Map<string, Promise<unknown>>()
  const engines = new Map<string, Engine>()
  const waitSettled = async (runId: string, timeoutMs = 5000): Promise<void> => {
    const pending = activeJobs.get(runId)
    if (!pending) return
    await Promise.race([pending.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
  }
  const presence = new Map<string, LeadPresence>()
  const thinking = new Set<string>()
  // 最近一回合失败的原因：空闲时挂在 presence.detail 上，下一回合成功后清掉。
  const failures = new Map<string, string>()
  async function setPresence(id: string, state: LeadPresence['state']) {
    const detail = state === 'idle' ? failures.get(id) : undefined
    if (presence.get(id)?.state === state && presence.get(id)?.detail === detail) return
    const value = { state, since: new Date().toISOString(), ...(detail ? { detail } : {}) }
    presence.set(id, value)
    await options.onPresence?.(id, value)
  }
  async function refreshPresence(id: string) {
    if (thinking.has(id)) return
    const pending = (await stores.attention.list({ requirementId: id, pending: true })).filter(item => item.kind !== 'assumption')
    const runs = await stores.runs.list({ requirementId: id })
    await setPresence(id, pending.length ? 'waiting' : runs.some((run) => run.workflowId !== 'lead' && run.status === 'running') ? 'working' : 'idle')
  }
  const post = (id: string, message: Omit<RoomMessage, 'id' | 'seq' | 'roomId' | 'at'>) => message.kind === 'task'
    ? withTaskReceiptLock(stores, id, () => stores.chat.post(id, message)) : stores.chat.post(id, message)
  const audit = (runId: string, message: unknown) => stores.events.append(runId, { type: 'log', actor: author, data: { level: 'info', message: JSON.stringify(message) } })
  const scopedEngine = createLeadEngine(options, profiles, onRunEvent, audit)
  const serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const next = (queues.get(id) ?? Promise.resolve()).catch(() => undefined).then(fn)
    queues.set(id, next)
    void next.finally(() => { if (queues.get(id) === next) queues.delete(id) }).catch(() => undefined)
    return next
  }

  async function onRunEvent(runId: string, event: EventEnvelope): Promise<void> {
    if (['node.started', 'node.finished', 'node.failed', 'human.requested', 'human.answered', 'run.finished', 'budget.exhausted', 'retry.suppressed'].includes(event.type)) {
      const observed = await stores.runs.get(runId)
      if (observed && observed.workflowId !== 'lead') await refreshPresence(observed.requirementId)
    }
    if (!['node.started', 'node.finished', 'run.finished', 'human.requested', 'review.exhausted', 'budget.warning', 'budget.exhausted', 'retry.suppressed', 'route.decided'].includes(event.type)) return
    const file = join(stores.meshonalDir, 'runs', runId, 'lead-projection.json')
    await withFileLock(file, async () => {
      const projection = await readJsonFile<{ events: number[]; stages: string[] }>(file) ?? { events: [], stages: [] }
      if (projection.events.includes(event.seq)) return
      const state = await stores.runs.get(runId) as TaskRunState | undefined
      if (!state || state.workflowId === 'lead') return
      if (event.type === 'run.finished') engines.delete(runId)
      const refs = { runId, nodeId: event.nodeId }
      if (state.kind === 'task' && event.type === 'node.started') {
        if (!projection.stages.includes('__task_started')) {
          await post(state.requirementId, { author, kind: 'task', text: `${state.origin?.title ?? state.workflowId}：已开始`, replyTo: state.origin?.messageId, refs: { taskRunId: runId, runId }, receipt: { status: 'started', hops: state.origin?.hops, chain: state.origin?.chain } })
          projection.stages.push('__task_started')
        }
      }
      if (state.kind === 'task' && event.type === 'run.finished') {
        const node = event.nodeId && state.nodes[event.nodeId]
        await post(state.requirementId, { author, kind: 'task', text: `${state.origin?.title ?? state.workflowId}：${state.status}${node ? `；${node.id} ${node.status}` : ''}`,
          replyTo: state.origin?.messageId, receipt: { status: state.status === 'succeeded' ? 'done' : state.status === 'failed' || state.status === 'cancelled' ? 'refused' : 'started', hops: state.origin?.hops, chain: state.origin?.chain }, refs: { ...refs, taskRunId: runId, artifacts: Object.values(state.nodes).flatMap((node) => node.outputs) } })
      }
      if (stores.config.lead?.progressUpdates !== true) {
        projection.events.push(event.seq)
        await writeFileAtomic(file, JSON.stringify(projection))
        return
      }
      let text: string | undefined
      if (event.type === 'run.finished') {
        const { status } = event.data as EventPayloads['run.finished']
        text = status === 'failed' || status === 'waiting_human' ? runEndText(state, status).text : `运行结束：${status}`
      }
      else if (event.type === 'human.requested') { const data = event.data as { ask: string; requestId: string }; text = `需要人工处理：${data.ask}` }
      else if (event.type === 'review.exhausted') text = `评审轮次已耗尽：${event.nodeId}`
      else if (event.type === 'budget.warning') text = '预算用量已达到告警线'
      else if (event.type === 'budget.exhausted') text = '预算已耗尽，需要决策'
      else if (event.type === 'retry.suppressed') text = `相同失败停止重试：${event.nodeId}`
      else if (event.type === 'route.decided') { const route = event.data as RouteDecision; text = `路由已决定：${route.tier} · ${route.workflowId}；${route.reason}` }
      else if (event.type === 'node.finished') {
        const snapshot = await stores.runs.getWorkflow(runId)
        if (snapshot) for (const stage of stageProgress(snapshot, state).filter((stage) => stage.status === 'done')) {
          if (projection.stages.includes(stage.id)) continue
          projection.stages.push(stage.id)
          await post(state.requirementId, { author, kind: 'progress', text: `阶段完成：${stage.title}`, refs })
        }
      }
      if (text) await post(state.requirementId, { author, kind: 'progress', text, refs: { ...refs,
        ...(event.type === 'human.requested' ? { requestId: (event.data as { requestId: string }).requestId } : {}) } })
      projection.events.push(event.seq)
      await writeFileAtomic(file, JSON.stringify(projection))
    })
  }

  function instrument(message: RoomMessage, title: string, scopedProfiles: Record<string, AgentProfile>, created: (state: TaskRunState) => Promise<void>, kind: 'task' | 'workflow' = 'task', origin?: TaskRunState['origin']) {
    return scopedEngine({ message, title, profiles: scopedProfiles, created, kind, origin })
  }

  async function launch(workflow: WorkflowDefinition, requirementId: string, message: RoomMessage, scopedProfiles = profiles, args: Record<string, unknown> = {}, parentRunId?: string, start: Pick<StartRunInput, 'budget' | 'route'> = {}, resend?: { origin: NonNullable<TaskRunState['origin']>; reason: string; resendOf: string }): Promise<{ runId: string; taskMessage?: RoomMessage }> {
    let resolveCreated!: (created: { runId: string; taskMessage?: RoomMessage }) => void
    let rejectCreated!: (error: unknown) => void
    let launchedRunId: string | undefined
    const ready = new Promise<{ runId: string; taskMessage?: RoomMessage }>((resolve, reject) => { resolveCreated = resolve; rejectCreated = reject })
    const engine = instrument(message, workflow.title, scopedProfiles, async (state) => {
      launchedRunId = state.runId
      engines.set(state.runId, engine)
      activeJobs.set(state.runId, job)
      const taskMessage = workflow.id.startsWith('task:') ? await post(requirementId, { author, kind: 'task', text: `${workflow.title}：已派发`, mentions: resend ? message.mentions : undefined,
        receipt: { status: 'sent', hops: state.origin?.hops, chain: state.origin?.chain, ...(resend ? { note: resend.reason } : {}) }, replyTo: message.id, refs: { taskRunId: state.runId, runId: state.runId } }) : undefined
      if (parentRunId && taskMessage) await stores.events.append(parentRunId, { type: 'task.dispatched', actor: author,
        data: { taskRunId: state.runId, role: workflow.nodes[0]?.kind === 'agent' ? workflow.nodes[0].role : workflow.id, title: workflow.title, by: message.author,
          ...(resend ? { resendOf: resend.resendOf, reason: resend.reason } : {}) } })
      resolveCreated({ runId: state.runId, taskMessage })
    }, workflow.id.startsWith('task:') ? 'task' : 'workflow', resend?.origin)
    const goal = await goalContext(stores, requirementId)
    const job: Promise<void> = engine.start({ workflow, requirementId, args: { ...args, __goal: goal }, ...start }).then(async (state) => {
      if (state.kind === 'task') await recordTaskImpact(stores, state)
      await refreshPresence(requirementId)
      if (options.onRunSettled) await Promise.resolve(options.onRunSettled(state)).catch(() => undefined)
    }).catch(async (error: unknown) => {
      rejectCreated(error)
      await post(requirementId, { author: system, kind: 'system', text: `运行失败：${errorText(error)}`, replyTo: message.id })
    }).finally(() => {
      jobs.delete(job)
      if (launchedRunId) {
        if (engines.get(launchedRunId) === engine) engines.delete(launchedRunId)
        if (activeJobs.get(launchedRunId) === job) activeJobs.delete(launchedRunId)
      }
    })
    jobs.add(job)
    void job.catch(() => undefined)
    return ready
  }

  async function executeAction(value: unknown, requirementId: string, message: RoomMessage, runId: string | undefined, index: number, route?: RouteDecision, reason?: string): Promise<LeadActionResult> {
    let actionName = (value && typeof value === 'object' && 'type' in value ? value.type : 'unknown') as LeadActionResult['action']
    try {
      validateAction(value)
      actionName = value.type
      if (!runId && !['start_run', 'resume_run', 'retry_run', 'cancel_run', 'dispatch_task'].includes(value.type)) throw new Error('该动作需要 Lead 回合上下文')
      if (runId) await audit(runId, { kind: 'lead.action', action: value, onBehalfOf: message.author })
      switch (value.type) {
        case 'reply':
          if (value.mentions?.some(id => ['steward', '管家', '总管'].includes(id))) throw new Error('群聊 @ 不会触发总管，请使用 steward.review 发起只读复核')
          await post(requirementId, { author, kind: 'text', text: value.text, mentions: value.mentions, replyTo: message.id })
          break
        case 'dispatch_task': {
          await checkDelegationHops(stores, message)
          const task = taskWorkflow(value.task, stores, await currentProfiles(), requirementId)
          await stores.chat.addMembers(requirementId, [{ id: `agent:${value.task.role}`, kind: 'agent', name: value.task.role, role: value.task.role }])
          const { runId: taskRunId } = await launch(task.workflow, requirementId, message, task.profiles, { __leadTask: value.task }, runId)
          return { action: actionName, ok: true, message: `任务已派发：${value.task.title}`, refs: { taskRunId, runId: taskRunId } }
        }
        case 'start_run': {
          if (!options.workflows) throw new Error('未接入 workflow 加载器')
          const workflow = await options.workflows.load(value.workflowId)
          const revision = options.workflows.get ? (await options.workflows.get(workflow.id)).rev : undefined
          const { runId: id } = await launch(workflow, requirementId, message, profiles, { ...value.args, ...(revision ? { workflowRev: revision } : {}), ...(route ? { tier: route.tier } : {}) }, runId, { budget: value.budget, route })
          return { action: actionName, ok: true, message: '运行已启动', refs: { runId: id } }
        }
        case 'resume_run': {
          const state = await requireRun(value.runId, requirementId)
          if (finished(state)) throw new Error('已终结运行不能继续')
          if ((state.status === 'running' && engines.has(state.runId)) || await runLiveness(stores, state.runId, state) === 'active') throw new Error('运行仍在执行')
          if (state.workflowId.startsWith('task:')) { await resumeTask(state.runId); break }
          const engine = engines.get(value.runId)
          if (!options.workflows) throw new Error('未接入 workflow 加载器')
          const workflow = await options.workflows.load(state.workflowId)
          await resume(state, workflow, engine ?? instrument(message, workflow.title, profiles, async () => {}), message)
          break
        }
        case 'retry_run': {
          const state = await requireRun(value.runId, requirementId)
          const retry = { nodeIds: value.nodeIds, reason: reason ?? message.text }
          if (state.workflowId.startsWith('task:')) { await resumeTask(state.runId, { retry, message }); break }
          if (!options.workflows) throw new Error('未接入 workflow 加载器')
          const workflow = await options.workflows.load(state.workflowId)
          await resume(state, workflow, instrument(message, workflow.title, profiles, async () => {}), message, retry)
          break
        }
        case 'cancel_run': {
          await requireRun(value.runId, requirementId)
          await (engines.get(value.runId) ?? options.engineFactory({ stores, profiles, harnesses: options.harnesses })).cancel(value.runId)
          break
        }
        case 'request_human': {
          const room = await stores.chat.getRoom(requirementId)
          if (!value.ask.trim() || !room?.members.some((member) => member.id === value.to && member.kind === 'human') && !stores.config.members?.some((member) => member.id === value.to)) throw new Error('待办接收人必须存在且问题不能为空')
          if (value.form === 'choice' && (!value.choices?.length || new Set(value.choices).size !== value.choices.length)) throw new Error('choice 待办必须有不重复的 choices')
          // 同一个问题问过就不再问：拒绝理由带着上次的答复回给 Lead，让它按答复推进而不是让人再等一轮。
          if (value.form !== 'approve') {
            const repeated = findRepeatedAsk(value.ask, await stores.attention.list({ requirementId }))
            if (repeated) throw new Error(repeatedAskMessage(repeated))
          }
          return await request(runId!, index, requirementId, value.ask, value.form, value.to, value.choices, value.assumption, value.timebox)
        }
        case 'propose_workflow_change': {
          if (!options.workflows) throw new Error('未接入 workflow-source store')
          if (!value.description.trim()) throw new Error('修改提案必须有 description')
          // 审批卡只有"通过/打回"和一行意见，人没法在那里补整份源码；没源码的提案批了也应用不了，直接退回。
          if (!value.source?.trim()) throw new Error('修改提案必须带完整 workflow 源码（source）。读不到源码时不要提案：在回复里说清要改什么，请人到总管那里提，总管会给出带差异预览的提案')
          const document = await options.workflows.get(value.workflowId)
          await audit(runId!, { kind: 'workflow.proposal', proposal: { ...value, baseRev: document.rev, requestId: `${runId}:lead-action-${index}` } })
          return await request(runId!, index, requirementId, `workflow 修改：${value.description}`, 'approve')
        }
        case 'update_notes': {
          const ref = await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'lead-notes.md' }, content: value.content,
            kind: 'other', author, producedBy: { runId: runId!, nodeId: 'lead' }, reason: `Lead 备忘；onBehalfOf ${JSON.stringify(message.author)}` })
          await stores.events.append(runId!, { type: 'artifact.written', actor: author, nodeId: 'lead', data: { ref, kind: 'other', sha256: sha256(value.content) } })
          return { action: actionName, ok: true, message: 'Lead 备忘已更新', refs: { artifacts: [ref] } }
        }
      }
      return { action: actionName, ok: true, message: '动作已执行' }
    } catch (error) { return { action: actionName, ok: false, message: errorText(error) } }
  }

  async function action(value: unknown, requirementId: string, message: RoomMessage, runId: string, index: number): Promise<LeadActionResult> {
    try {
      validateAction(value)
      let current: LeadAction = value
      let route: RouteDecision | undefined
      const delegate = async (next: LeadAction) => {
        const result = await executeAction(next, requirementId, message, runId, index, route, `Lead 响应消息 ${message.id}：${message.text}`)
        if (!result.ok) throw new Error(result.message)
        return result
      }
      const local = createCommandRegistry({ stores, audit: (entry) => audit(runId, { kind: 'command', ...entry }),
        startRun: (input) => delegate({ type: 'start_run', workflowId: input.workflowId, ...(input.args ? { args: input.args } : {}), ...(input.budget ? { budget: input.budget } : {}) }),
        dispatchTask: (input) => delegate({ type: 'dispatch_task', task: input.task }),
        resumeRun: (input) => delegate({ type: 'resume_run', runId: input.runId }),
        retryRun: (input) => delegate({ type: 'retry_run', ...input }),
        cancelRun: (input, context) => delegate({ type: 'cancel_run', runId: input.runId, reason: context.reason! }),
        route: async (input, context) => {
          if (!options.workflows) throw new Error('未接入 workflow 加载器')
          const workflows = options.workflows.list ? await options.workflows.list() : await Promise.all(stores.config.workflows.map(async (id) => {
            const workflow = await options.workflows!.load(id)
            return { id: workflow.id, snapshot: snapshotWorkflow(workflow) }
          }))
          return (options.route ?? routeRequirement)({ stores, ...input, workflows, model: options.routeModel, by: context.actor })
        },
        extensions: (['reply', 'request_human', 'propose_workflow_change', 'update_notes'] as const).map((type): CommandSpec => ({
          id: `lead.${type}`, title: type, kind: 'command', risk: 'write', minRole: 'member',
          input: { type: 'object', ...actionSchemas[type] }, handler: (input) => delegate({ ...input, type } as LeadAction),
        })),
      })
      const commands = options.commands ?? local
      const context = { actor: message.author, reason: current.type === 'cancel_run' ? current.reason : `Lead 响应消息 ${message.id}：${message.text}` }
      if (current.type === 'command') {
        if (current.id === 'steward.review') {
          if (!options.requestStewardReview) throw new Error('当前运行环境未接入总管复核')
          if (message.author.type !== 'human' || !explicitlyAsksSteward(message.text)) throw new Error('只有群里真人明确要求时才能转给本空间总管')
          requireRole(stores, message.author, 'member', '请求总管复核')
          const { text, runId: target } = current.input ?? {}
          if (typeof text !== 'string' || !text.trim() || text.length > 4000 || (target !== undefined && (typeof target !== 'string' || !target))) throw new Error('总管复核需要 1–4000 字的说明和可选的运行 ID')
          if (target) await requireRun(target, requirementId)
          await options.requestStewardReview({ requirementId, leadRunId: runId, request: message, text: text.trim(), runId: target })
          return { action: current.type, ok: true, message: '已提交本空间总管只读复核；总管的回执会回到群内' }
        }
        const progress = current.id === 'goal.progress'
        if (!progress && commands.list().find((command) => command.id === (current as Extract<LeadAction, { type: 'command' }>).id)?.risk !== 'read') throw new Error('command 动作只允许 read 命令或 goal.progress')
        const input = { ...current.input }
        if (input.requirementId !== undefined && input.requirementId !== requirementId) throw new Error('命令不能操作其他需求')
        if (input.runId) await requireRun(String(input.runId), requirementId)
        if (['requirement.status', 'attention.list', 'goal.read', 'goal.progress', 'artifact.read'].includes(current.id)) input.requirementId = requirementId
        if (progress) {
          const goal = (await stores.runs.get(runId))?.args.__goal as Awaited<ReturnType<typeof goalContext>> | undefined
          if (!goal || goal.legacy) throw new Error('目标尚未由人建立')
          if (input.expectedVersion !== undefined && input.expectedVersion !== goal.version) throw new Error('目标版本与本回合快照不符')
          input.expectedVersion = goal.version
        }
        const result = await (progress ? local : commands).run(current.id, input, { actor: author,
          ...(progress ? { reason: context.reason, requirementScope: requirementId } : {}) })
        return { action: current.type, ok: result.ok, message: result.ok ? JSON.stringify(result.result ?? result.message) : result.message }
      }
      if (current.type === 'start_run' && current.workflowId === 'auto') {
        const routed = await startRouted(stores, [], { ...current, requirementId }, author, async () => {
          const result = await commands.run('route.preview', { requirementId, hint: message.text }, context)
          if (!result.ok) throw new Error(result.message)
          return result.result as RouteDecision
        }, message.id)
        route = routed.route
        current = { ...current, workflowId: routed.workflowId, args: routed.args }
      }
      const mapping: Partial<Record<LeadAction['type'], string>> = { start_run: 'run.start', resume_run: 'run.resume', retry_run: 'run.retry', cancel_run: 'run.cancel', dispatch_task: 'task.dispatch' }
      const id = mapping[current.type] ?? `lead.${current.type}`
      if (current.type === 'resume_run' || current.type === 'retry_run' || current.type === 'cancel_run') await requireRun(current.runId, requirementId)
      if (current.type === 'dispatch_task' && options.commands?.list().some(command => command.id === id)) await checkDelegationHops(stores, message)
      const registry: CommandRegistry = commands.list().some((command) => command.id === id) ? commands : local
      const result = await registry.run(id, { ...current, requirementId, ...(route ? { route } : {}) }, context)
      const executed = result.result as LeadActionResult | undefined
      return executed && typeof executed === 'object' && 'action' in executed ? executed
        : { action: current.type, ok: result.ok, message: result.message,
          ...(result.ok && result.result && typeof result.result === 'object' && 'runId' in result.result ? { refs: { runId: String(result.result.runId), ...(current.type === 'dispatch_task' ? { taskRunId: String(result.result.runId) } : {}) } } : {}) }
    } catch (error) {
      return { action: value && typeof value === 'object' && 'type' in value ? value.type as LeadAction['type'] : 'reply', ok: false, message: errorText(error) }
    }
  }

  async function requireRun(runId: string, requirementId: string) {
    const state = await stores.runs.get(runId)
    if (!state || state.requirementId !== requirementId) throw new Error('运行不存在或属于其他需求')
    return state
  }
  async function request(runId: string, index: number, requirementId: string, ask: string, form: AttentionItem['form'], to?: string, choices?: string[], assumption?: string, timebox?: AttentionItem['timebox']): Promise<LeadActionResult> {
    const item = await stores.attention.create({ requestId: `${runId}:lead-action-${index}`, runId, nodeId: 'lead', requirementId, ask, form, choices, assignees: to ? [to] : undefined, timebox: timebox ?? stores.config.human, assumption })
    await stores.events.append(runId, { type: 'human.requested', actor: author, nodeId: 'lead', data: { requestId: item.requestId, ask, form, choices, timebox: item.timebox, assumption } })
    await post(requirementId, { author, kind: 'attention', text: ask, mentions: to ? [to] : undefined, refs: { requestId: item.requestId, runId } })
    return { action: 'request_human', ok: true, message: ask, refs: { requestId: item.requestId, runId } }
  }

  async function turn(requirementId: string, message: RoomMessage, driveInput?: GoalDriverTickInput): Promise<LeadTurnResult> {
    const selector = leadSelector()
    if (!selector) {
      const text = `Lead 回合失败：${missingHarness('lead')}`
      failures.set(requirementId, '上一回合失败：没有指定执行器')
      await post(requirementId, { author: system, kind: 'system', replyTo: message.id, text })
      throw new LeadTurnError(text)
    }
    const turnActor: Actor = { type: 'agent', role: 'lead', harness: selector.harness, model: selector.model }
    if (!driveInput) await post(requirementId, { author: turnActor, kind: 'system', text: 'Lead 已接手', replyTo: message.id, receipt: { status: 'taken' } })
    const goal = await goalContext(stores, requirementId)
    const drive = driveInput?.drive
    const prompt = await leadContext(stores, requirementId, message, { instructions: profiles.lead!.instructions, goal,
      stewardReview: Boolean(options.requestStewardReview),
      drive: drive && { ...drive, reason: driveInput?.reason ?? drive.reason }, commands: options.commands?.list() ?? createCommandRegistry({ stores, audit: async () => {} }).list() })
    const workflow: WorkflowDefinition = { id: 'lead', title: 'Lead 回合', version: '1', stages: [], nodes: [{
      id: 'lead', kind: 'agent', title: 'Lead 回合', role: 'lead', harness: selector, prompt, resultSchema: LEAD_TURN_SCHEMA, writeScope: [], session: 'fresh', ...(drive ? { timeoutMs: 5 * 60_000 } : {}),
    }] }
    const engine = instrument(message, 'Lead 回合', profiles, async (state) => { engines.set(state.runId, engine) })
    const state = await engine.start({ workflow, requirementId, args: { __goal: goal, ...(drive ? { __goalDrive: drive } : {}) } }) as TaskRunState
    engines.delete(state.runId)
    if (drive) await recordRunFinished(stores, state)
    if (state.status !== 'succeeded') {
      const error = state.nodes.lead?.error ?? state.status
      const env = envFailureOf(error)
      failures.set(requirementId, `上一回合失败：${env.kind ?? briefError(env.cause, 60)}`)
      await post(requirementId, { author: system, kind: 'system', replyTo: message.id, refs: { runId: state.runId },
        text: env.kind ? `Lead 回合失败：${env.kind}。${env.hint}。\n原因：${briefError(env.cause)}` : `Lead 回合失败：${briefError(error)}` })
      // 调用方（server）可能把 message 再写一条到群里：只放中文摘要，原文已由上面那条说明带上。
      throw new LeadTurnError(`Lead 回合失败：${env.kind ?? briefError(env.cause, 160)}${env.resetAt === undefined ? '' : `（预计 ${formatResetAt(env.resetAt)}）`}`, env.kind, env.resetAt)
    }
    failures.delete(requirementId)
    const result = state.nodes.lead!.result as LeadTurn
    await post(requirementId, { author: turnActor, kind: 'text', text: result.reply, receipt: { status: 'replied' }, replyTo: message.id, refs: { runId: state.runId } })
    const results: LeadActionResult[] = []
    let startedWork = false, requestedReview = false
    for (const [index, value] of result.actions.entries()) {
      const work = value && startsWork(value)
      const protectedAction = value && (value.type === 'command' ? value.id === 'goal.progress' : !['reply', 'update_notes'].includes(value.type))
      const blocked = driveInput && protectedAction && (work && startedWork ? '本轮已经派发一项工作' : await goalTurnBlocker(stores, requirementId, driveInput, value))
      const review = value?.type === 'command' && value.id === 'steward.review'
      const prohibited = blocked || (review && requestedReview ? '一次群聊回合只可转交一次总管复核' : undefined)
      if (review) requestedReview = true
      const executed: LeadActionResult = prohibited ? { action: value.type, ok: false, message: prohibited } : await action(value, requirementId, message, state.runId, index)
      if (work && executed.ok) startedWork = true
      if (value.type === 'propose_workflow_change') executed.action = value.type
      results.push(executed)
      await audit(state.runId, { kind: 'lead.action-result', result: executed, onBehalfOf: message.author })
      if (!executed.ok || value.type === 'command') await post(requirementId, { author: system, kind: 'system', replyTo: message.id, refs: executed.refs,
        text: executed.ok ? `${executed.action}：成功；${executed.message}` : `Lead ${ACTION_LABEL[executed.action] ?? `动作 ${executed.action} `}失败：${executed.message}` })
    }
    return { run: state, results }
  }

  function goalTick(requirementId: string, input: GoalDriverTickInput = {}): Promise<GoalDriverTickResult> {
    return serial(requirementId, async () => {
      const drive = input.drive ?? driveView(await readGoalDrive(stores, requirementId))
      const scoped = { ...input, drive, definitionHash: input.definitionHash ?? goalDefinitionHash(await goalContext(stores, requirementId)) }
      const skipped = await goalTurnBlocker(stores, requirementId, scoped)
      if (skipped) return { results: [], skipped }
      thinking.add(requirementId)
      try {
        await setPresence(requirementId, 'thinking')
        const message = await post(requirementId, { author: system, kind: 'system', text: `持续目标推进：${input.reason ?? '核对目标并继续下一步'}` })
        return await turn(requirementId, message, scoped)
      } finally { thinking.delete(requirementId); await refreshPresence(requirementId) }
    })
  }

  async function resendTask(requirementId: string, message: RoomMessage, reason: string): Promise<RoomMessage> {
    return serial(requirementId, async () => {
      const messages = await stores.chat.list(requirementId)
      const original = messages.find(entry => entry.id === message.id)
      if (!original || original.roomId !== requirementId) throw new TaskResendConflictError('原任务消息已丢失；请刷新群聊后重新向 @lead 发起任务')
      assertTaskResendable(messages, original)
      if (!reason.trim()) throw new TaskResendConflictError('重发必须填写原因；请补充后重试')
      const state = original.refs?.taskRunId ? await stores.runs.get(original.refs.taskRunId) : undefined
      if (!state || state.requirementId !== requirementId || state.kind !== 'task' || !state.origin || !state.args.__leadTask) {
        throw new TaskResendConflictError('原任务运行或任务定义已丢失，无法重发；请在群聊向 @lead 重新描述任务并派发')
      }
      let task: ReturnType<typeof taskWorkflow>
      try { task = taskWorkflow(state.args.__leadTask as import('../types.js').TaskSpec, stores, await currentProfiles(), requirementId) }
      catch (error) { throw new TaskResendConflictError(`原任务无法恢复：${errorText(error)}；请恢复角色与任务配置，或向 @lead 重新发起任务`) }
      if (task.workflow.id !== state.workflowId) throw new TaskResendConflictError('原任务定义与 workflow 不一致；请核对运行记录后向 @lead 重新发起任务')
      let parentRunId: string | undefined
      for (const candidate of await stores.runs.list({ requirementId })) {
        if (candidate.workflowId !== 'lead') continue
        const events = await stores.events.read(candidate.runId, { types: ['task.dispatched'] })
        if (events.some(event => (event.data as import('../types.js').EventPayloads['task.dispatched']).taskRunId === state.runId)) {
          parentRunId = candidate.runId
          break
        }
      }
      // 重发是同一份工作的新尝试，不是下游派活；不能重新计算 hops 或向 chain 追加原运行。
      const result = await launch(task.workflow, requirementId, original, task.profiles, structuredClone(state.args), parentRunId,
        { budget: state.budget, route: state.route }, { origin: { ...structuredClone(state.origin), messageId: original.id }, reason, resendOf: state.runId })
      return result.taskMessage!
    })
  }

  async function resume(state: RunState, workflow: WorkflowDefinition, engine: Engine, message: RoomMessage, retry?: { nodeIds?: string[]; reason?: string }): Promise<void> {
    let started = false
    let settleDone!: () => void
    const settlePromise = new Promise<void>((resolve) => { settleDone = resolve })
    const report = async (error: unknown) => {
      await post(state.requirementId, { author: system, kind: 'system', text: `运行失败：${errorText(error)}`, replyTo: message.id, refs: { runId: state.runId } })
    }
    try {
      await resumeInBackground(onStarted => {
        const opts = { ...retry, onStarted: () => {
          started = true
          engines.set(state.runId, engine)
          activeJobs.set(state.runId, settlePromise)
          onStarted()
        } }
        return retry ? engine.retry(state.runId, workflow, opts) : engine.resume(state.runId, workflow, opts)
      }, {
        jobs, onError: report,
        onSettled: async result => {
          try {
            // 节点异常会被引擎收敛为 failed 状态，不一定表现为 Promise rejection。
            if (result?.status === 'failed') await report(Object.values(result.nodes).find(node => node.error)?.error ?? '节点执行失败')
            if (result?.kind === 'task') await recordTaskImpact(stores, result)
            if (result && options.onRunSettled) await Promise.resolve(options.onRunSettled(result)).catch(() => undefined)
          } finally {
            if (started && engines.get(state.runId) === engine) engines.delete(state.runId)
            if (activeJobs.get(state.runId) === settlePromise) activeJobs.delete(state.runId)
            settleDone()
            await refreshPresence(state.requirementId)
          }
        },
      })
    } catch (error) {
      if (!started) settleDone()
      throw error
    }
  }

  async function resumeTask(runId: string, options: { foreground?: boolean; retry?: { nodeIds?: string[]; reason?: string }; message?: RoomMessage } = {}): Promise<RunState> {
    const state = await stores.runs.get(runId) as TaskRunState | undefined
    if (!state || !state.workflowId.startsWith('task:') || !state.origin || !state.args.__leadTask) throw new Error('缺少临时任务定义或来源')
    if (finished(state) && !options.retry) return state
    const trigger = options.message ?? (await stores.chat.list(state.requirementId)).find((message) => message.id === state.origin!.messageId)
    if (!trigger) throw new Error('任务触发消息不存在')
    const task = taskWorkflow(state.args.__leadTask as import('../types.js').TaskSpec, stores, await currentProfiles(), state.requirementId)
    const engine = (options.retry ? undefined : engines.get(runId)) ?? instrument(trigger, task.workflow.title, task.profiles, async () => {})
    // CLI 前台调用保留完整结果和异常；网页入口只等待启动回执。
    if (options.foreground) {
      try {
        const result = await (options.retry ? engine.retry(runId, task.workflow, options.retry) : engine.resume(runId, task.workflow))
        await recordTaskImpact(stores, result)
        return result
      } finally { await refreshPresence(state.requirementId) }
    }
    await resume(state, task.workflow, engine, trigger, options.retry)
    return (await stores.runs.get(runId))!
  }

  async function onAttention(input: AttentionItem): Promise<boolean> {
    if (input.kind === 'assumption') {
      await reconcileAssumptions(stores)
      // 人类改答了假设：节点及下游已标为 stale；若运行未在执行则交由调用方自动续跑，避免再手工去运行页点恢复。
      if (input.answer !== input.assumption) {
        const current = await stores.runs.get(input.runId)
        if (current && current.workflowId !== 'lead' && current.status !== 'running' && !engines.has(input.runId)) {
          if (current.workflowId.startsWith('task:')) { await resumeTask(current.runId); return true }
          return false
        }
      }
      return true
    }
    const state = await stores.runs.get(input.runId)
    // 先尝试直接唤醒本进程仍在运行的引擎（包含并发 task 分支）；避免直接走 resume/resumeTask 碰撞租约。
    if (state && state.workflowId !== 'lead' && engines.get(input.runId)?.notifyAnswered?.(input.runId)) return true
    // 若运行恰好处于 runtime.closed → 释放租约的收尾竞态窗口，等待其平滑落盘释放后再续跑。
    if (state && state.workflowId !== 'lead' && (engines.has(input.runId) || activeJobs.has(input.runId))) {
      await waitSettled(input.runId)
    }
    if (state?.workflowId.startsWith('task:')) { await resumeTask(state.runId); return true }
    if (state?.workflowId !== 'lead') return false
    const handled = await serial(state.requirementId, () => withFileLock(join(stores.meshonalDir, 'runs', input.runId, 'lead-approval'), async () => {
      const item = (await stores.attention.list()).find((item) => item.requestId === input.requestId)
      if (!item?.answeredAt || (item.answeredBy?.type !== 'human' && !(item.form === 'answer' && item.handedBack && item.answeredBy?.type === 'system'))) throw new Error('必须由人先回答待办')
      const events = await stores.events.read(item.runId, { types: ['log'] })
      const logs = events.map((event) => { try { return JSON.parse((event.data as { message: string }).message) } catch { return {} } })
      if (logs.some((log) => log.kind === 'lead.approval-result' && log.requestId === item.requestId)) return { fresh: false, item }
      const proposal = logs.find((log) => log.kind === 'workflow.proposal' && log.proposal.requestId === item.requestId)?.proposal as Proposal | undefined
      await stores.events.append(item.runId, { type: 'human.answered', actor: item.answeredBy, nodeId: 'lead', data: { requestId: item.requestId, decision: item.decision, answer: item.answer } })
      let text = `人工已处理：${item.ask}`
      if (proposal && item.decision === 'approve') {
        const source = proposal.source
        if (!source?.trim()) throw new Error('提案没有源码，应用不了；请让 @lead 说清要改什么，再到总管那里提带差异预览的提案')
        if (!options.workflows) throw new Error('未接入 workflow-source store')
        const result = await options.workflows.replaceSource(proposal.workflowId, { source, baseRev: proposal.baseRev, reason: proposal.description, author, onBehalfOf: item.answeredBy })
        if (result && typeof result === 'object' && 'error' in result) {
          await audit(item.runId, { kind: 'lead.approval-failed', requestId: item.requestId, result, onBehalfOf: item.answeredBy })
          await post(item.requirementId, { author: system, kind: 'system', text: `workflow 修改失败：${JSON.stringify(result)}`, refs: { requestId: item.requestId } })
          throw new Error('workflow 修改冲突或校验失败')
        }
        text = `workflow 修改已应用：${proposal.description}`
      } else if (proposal) text = `workflow 修改已拒绝：${proposal.description}`
      await audit(item.runId, { kind: 'lead.approval-result', requestId: item.requestId, onBehalfOf: item.answeredBy, decision: item.decision })
      const posted = await post(item.requirementId, { author, kind: 'system', text, refs: { runId: item.runId, requestId: item.requestId } })
      return { fresh: true, item, posted }
    }))
    const drive = handled.fresh ? await readGoalDrive(stores, handled.item.requirementId) : undefined
    if (handled.fresh && !drive && options.autoContinueOnAttention && handled.item.decision !== 'cancelled' && handled.item.decision !== 'reject') {
      const followUpActor: Actor = handled.item.answeredBy?.type === 'human' ? handled.item.answeredBy : { type: 'human', id: 'owner' }
      const decisionLine = [handled.item.decision, handled.item.answer].filter(Boolean).join('：') || '已确认'
      const trigger: RoomMessage = {
        id: `auto-continue-${handled.item.requestId}`,
        seq: handled.posted?.seq ?? 0,
        roomId: handled.item.requirementId,
        at: new Date().toISOString(),
        author: followUpActor,
        kind: 'text',
        mentions: ['lead'],
        text: `@lead 人工已完成待办处理（问题：${handled.item.ask.slice(0, 160)}；决定：${decisionLine}）。请基于该决定立即继续推进本需求，不要空转等待。`,
        refs: { runId: handled.item.runId, requestId: handled.item.requestId },
      }
      const next = serial(handled.item.requirementId, async () => {
        thinking.add(handled.item.requirementId)
        try { await setPresence(handled.item.requirementId, 'thinking'); await turn(handled.item.requirementId, trigger) }
        catch { /* 回合失败已由 turn 写入群消息和 presence.detail */ }
        finally { thinking.delete(handled.item.requirementId); await refreshPresence(handled.item.requirementId) }
      }).finally(() => { jobs.delete(next) })
      jobs.add(next)
      void next.catch(() => undefined)
    }
    return true
  }

  return {
    executeAction, resendTask, goalTick, selectorIdentity: () => sha256(JSON.stringify(selector)),
    hasActiveRun: (runId: string): boolean => engines.has(runId) || activeJobs.has(runId),
    notifyActive: (runId: string): boolean => Boolean(engines.get(runId)?.notifyAnswered?.(runId)),
    onMessage(requirementId: string, message: RoomMessage, input: { private?: boolean } = {}): Promise<LeadTurnResult | undefined> {
      if (!['human', 'agent'].includes(message.author.type) || message.author.type === 'agent' && message.author.role === 'lead' || !(input.private || message.mentions?.includes('lead') || /(^|\s)@lead\b/i.test(message.text))) return Promise.resolve(undefined)
      if (message.roomId !== requirementId) return Promise.reject(new Error('消息不属于当前需求'))
      return serial(requirementId, async () => {
        thinking.add(requirementId)
        try { await setPresence(requirementId, 'thinking'); return await turn(requirementId, message) }
        finally { thinking.delete(requirementId); await refreshPresence(requirementId) }
      })
    },
    getPresence: (requirementId: string): LeadPresence => ({ ...(presence.get(requirementId) ?? { state: 'idle', since: new Date().toISOString() }) }),
    onRunEvent, onAttention: async (item: AttentionItem) => { try { return await onAttention(item) } finally { await refreshPresence(item.requirementId) } }, resumeTask,
    async drain(): Promise<void> {
      while (queues.size || jobs.size) await Promise.all([...queues.values(), ...jobs])
    },
  }
}
