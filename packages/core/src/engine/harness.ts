import { resolveSecret } from '../secrets/index.js'
import { recordRecipe } from './recipe.js'
import { invocationRecorder, saveInvocationContext } from '../eval/replay-context.js'
import { captureContext, type CaptureContext } from './checkpoints.js'
import { startInvocation } from './invocations.js'
import { sessionWaitLog, sessionClock } from './session-wait.js'
import { nodeSession } from './node-session.js'
import { snapshotPrompt } from './snapshots.js'
import { assembleInputs, stageInputs } from './input-delivery.js'
import { randomUUID } from 'node:crypto'
import { writeFileAtomic } from '../store/fs-utils.js'
import { mkdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { EngineDeps } from '../interfaces.js'
import type { Actor, AgentNodeDef, ContextItem, DispatchCandidate, DispatchWait, EventPayloads, EventType, FailureRecord, HarnessEvent, HarnessRequest, HarnessResult, NodeContext, NodeDef, NodeState, RunState, InvocationEnd, ModelConfig, Usage } from '../types.js'
import { estimateTokens } from '../util/tokens.js'
import { addUsage } from '../insights/usage.js'
import { assertNoSymlinks } from '../store/fs-utils.js'
import { runDir } from '../store/paths.js'
import { createKnowledgeRouter } from '../knowledge/router.js'
import { runStructured, structuredFormat } from './structured.js'
import { inlineLimits, manifestLine } from './context-inputs.js'
import { collectSecrets, createRedactor, redactValue } from '../util/redact.js'
import { Semaphore } from './process.js'
import { WriteGuard, type FinishGuard } from './guard.js'
import { ToolSpans } from './tool-spans.js'
import { unverifiedClaims } from '../steward/claim-check.js'
import { harnessSelectors, isRemoteTarget, resolveHarnessSelector, selectHarness } from './selection.js'
import { intersectWriteScopes, unwritableMessage, unwritableOutputs } from './scope.js'
import { completionPrompt, completionSchema, checkCompletion, completionErrors, resultSummary } from './completion.js'
import { FailureError } from './fingerprint.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { AGENT_EXITED, DEVICE_UNAVAILABLE, harnessEnvFailure, isTransientEnvFailure, withEnvHint, worthBlaming } from './harness-failure.js'
import { checkHarnessCircuit, recordHarnessFailure, recordHarnessSuccess, type HarnessHealthEntry } from './harness-circuit.js'
import { quotaResetAt } from './quota-guard.js'
import { blockedSteps, coolingNote, DEFAULT_RESET_WAIT_MINUTES, surveyOptions, worthLastTry, type DispatchOption } from './dispatch.js'
import { dispatchQueue, INTERACTIVE, type DispatchSlot } from './dispatch-queue.js'
import { rankCandidates } from './dispatch-rank.js'
import { recordDispatch } from './dispatch-record.js'
import { policyMatchesScope, reserveScopedBudget, settleScopedBudget } from './scoped-budget.js'
import { formatResetAt, MAX_RESET_WAIT_MS, parseRetryAt, type RetryAtHint } from './retry-at.js'
import { extractJsonBlock } from '../util/json-block.js'
import { listFiles, matchGlob } from '../util/glob.js'
import { workingDirectory, sandboxCall, cwdGuard, saveWorktreeDiff, recordGateEdits } from './execution.js'
import { withAttentionStaleness } from '../insights/attention.js'
import { byResumeWhen } from '../attention/resume-when.js'

const listPaths = (paths: string[]) => `${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ` 等 ${paths.length} 个` : ''}`

export class BlockedError extends Error {}
export class WorktreeRecoveryError extends BlockedError {}
export type Emit = <T extends EventType>(type: T, data: EventPayloads[T], nodeId?: string, actor?: Actor) => Promise<void>
export interface HarnessHost {
  deps: EngineDeps
  graph?: {
    get(id: string): { def: NodeDef; parent?: string } | undefined
    entries?(): IterableIterator<[string, { def: NodeDef; parent?: string }]>
  }
  state: RunState
  emit: Emit
  save(): Promise<void>
  signal: AbortSignal
  timestamp(): string
  budget?: { check(): Promise<boolean> }
  semaphore: Semaphore
  guard: WriteGuard
  override?: string
  setLessonRecall?(nodeId: string, recalled: Awaited<ReturnType<NonNullable<EngineDeps['lessons']>['recall']>> | undefined): void
}

export async function callHarness(host: HarnessHost, node: AgentNodeDef, ctx: NodeContext, ns: NodeState, acquireSlot = true, directories: string[] = [], capture?: CaptureContext, validateOutput?: (data: unknown) => string[]): Promise<{ data: unknown; actor: Actor }> {
  let slot: DispatchSlot | undefined
  const invoke = async (): Promise<{ data: unknown; actor: Actor }> => {
    host.signal.throwIfAborted()
    const identity = capture ?? captureContext(host, node.id) ?? { role: 'producer' }
    const { stores, profiles, harnesses, knowledge } = host.deps
    const profile = profiles[node.role]
    if (!profile) throw new Error(`角色不存在：${node.role}`)
    // 只有图里本身就是 agent 的节点要自己交产出；门禁评分、评审、规划、判决借用节点定义调用模型，产出不归它们写。
    const producesOutputs = !identity.snapshot && (host.graph?.get(node.id)?.def.kind ?? node.kind) === 'agent'
    if (producesOutputs) {
      // 声明的产出写不了，跑完也必缺产物或判越界；开跑前就停，别白花一整轮。
      const unwritable = unwritableOutputs(node.outputs ?? [], relative(stores.projectDir, ctx.workspaceDir), profile.writeScope, node.writeScope)
      if (unwritable.length) throw new BlockedError(unwritableMessage(node.id, node.role, unwritable, intersectWriteScopes(profile.writeScope, node.writeScope), profile.writeScope, node.writeScope))
    }
    const cwd = await workingDirectory(host, node, ctx, ns)
    ctx = { ...ctx, projectDir: cwd }
    const selection = { config: stores.config, profiles, harnesses }
    const base = selectHarness(node.role, node.harness, selection, host.override)
    const task = typeof node.prompt === 'function' ? await node.prompt(ctx) : node.prompt
    // 只有图里的 agent 节点重试时自动续会话；评审、规划、判决等借用节点定义的调用照旧每次新开
    const resumeAfter = node.session === 'resume' || !producesOutputs ? undefined : resumableFailure(ns)
    // 人工或 Lead 发起的重试会清掉 ns.error，续会话时原因从失败记录里补，否则 agent 不知道这一轮要补什么
    const failureNote = ns.error ?? resumeAfter?.message
    const retryNote = [failureNote ? `上一次失败原因：${failureNote}` : '', ctx.feedback ? `上一次评审未通过，意见如下：${ctx.feedback}` : ''].filter(Boolean).join('\n')
    const items: ContextItem[] = []
    const add = (source: ContextItem['source'], title: string, text: string, ref?: string) => {
      items.push({ id: `${source}-${items.length}`, source, title, ref, tokens: estimateTokens(text), included: true })
    }
    add('role', profile.title, profile.instructions)
    const skills = `技能清单：${profile.skills.join(', ') || '（无）'}`
    add('skill', '技能清单', skills)
    const summaries: string[] = []
    const declared = Array.isArray(node.knowledge) ? { prefetch: node.knowledge, mode: 'prefetch' as const } : node.knowledge
    const spec = declared || profile.knowledge !== undefined ? { ...declared, bases: declared?.bases ?? profile.knowledge } : undefined
    const prefetch = Array.isArray(node.knowledge) ? node.knowledge : node.knowledge?.mode === 'tool' ? [] : node.knowledge?.prefetch ?? []
    // 接上空的 KnowledgeStore 不代表已迁移；批准绑定之前仍使用旧知识源。
    const hasBindings = stores.kb && (await stores.kb.bindings()).length > 0
    for (const query of prefetch) {
      if (stores.kb && (hasBindings || spec?.bases !== undefined || query.bases !== undefined)) {
        const queryId = randomUUID()
        const result = await host.guard.system(['.meshonal/knowledge/queries.jsonl', '.meshonal/space-events.jsonl*'], () => stores.kb!.route(query, { bases: spec?.bases, caller: { queryId, runId: ctx.runId, nodeId: node.id, requirementId: ctx.requirementId, role: node.role, via: 'prefetch' } }))
        const file = join(runDir(stores.meshonalDir, ctx.runId), 'context/knowledge', `${queryId}.md`)
        await assertNoSymlinks(stores.meshonalDir, file)
        await writeFileAtomic(file, result.hits.map(hit => `## ${hit.title}\n${hit.ref}\n${hit.snippet}`).join('\n\n'))
        await host.emit('knowledge.query', { query, sources: result.bases.map(b => b.id), hits: result.hits.length, queryId, bases: result.bases, top: result.hits.map((h, i) => ({ baseId: h.baseId, ref: h.ref, score: h.score ?? 0, rank: i + 1 })), latencyMs: result.latencyMs, tokens: result.tokens, via: 'prefetch' }, node.id)
        add('knowledge', query.text, result.hits.map(h => h.snippet).join('\n'), file)
        summaries.push(`知识检索结果：${file}\n${result.hits.map(h => `${h.ref}: ${h.snippet}`).join('\n')}`)
      } else {
        const { hits, sources } = await createKnowledgeRouter(knowledge).query(query)
        await host.emit('knowledge.query', { query, sources, hits: hits.length }, node.id)
        for (const hit of hits) { add('knowledge', hit.title, hit.snippet, hit.ref); summaries.push(`${hit.ref}: ${hit.snippet}`) }
      }
    }
    let knowledgeTools = ''
    if (stores.kb && spec && spec.mode !== 'prefetch') {
      const bindings = await stores.kb.bindings()
      const bases = (await stores.kb.list()).filter(kb => kb.version && (!spec.bases || spec.bases.includes(kb.id)) && bindings.some(b => b.baseId === kb.id && b.enabled && (!b.roles || b.roles.includes(node.role))))
      knowledgeTools = `知识库：\n${bases.map(kb => `${kb.id} — ${kb.name}：${kb.description}；intents=${kb.intents.join(',')}`).join('\n')}\n按需查询：meshonal kb query "<问题>" --base <id> --project "${stores.projectDir}"`
      add('knowledge', '可用知识库', knowledgeTools)
    }

    const recalled = host.deps.lessons && await host.deps.lessons.recall({ runId: ctx.runId, nodeId: node.id, role: node.role,
      paths: [...(node.writeScope ?? profile.writeScope), ...(node.inputs ?? []).map((input) => input.path)], feedback: [ctx.feedback, ns.error].filter(Boolean).join('\n') || undefined })
    if (node.kind === 'agent' && host.setLessonRecall) host.setLessonRecall(node.id, recalled)
    const lessonText = recalled && !recalled.holdout && recalled.text ? `经验：\n${recalled.text}` : ''
    if (lessonText) add('lesson', '经验', lessonText)
    if (recalled?.lessons.length) await host.emit('lesson.recalled', { ids: recalled.lessons.map((lesson) => lesson.id), holdout: recalled.holdout, tokens: recalled.tokens }, node.id)
    const schema = completionSchema(node.resultSchema, node.completion)
    const completion = completionPrompt(node.completion)
    // 节点目标原本只给界面看；执行者同样需要知道这一步为什么做、做到什么程度
    const brief = [node.goal && !task.includes(node.goal) ? `目标：${node.goal}` : '', task].filter(Boolean).join('\n')
    add('prompt', node.title, [brief, completion, retryNote].filter(Boolean).join('\n'))
    const budgetTokens = stores.config.contextBudgetTokens ?? 200000
    // 留下一半预算给 harness 的系统提示、工具和运行中读取的文件。
    const room = Math.floor(budgetTokens / 2) - items.reduce((sum, item) => sum + item.tokens, 0)
    const inputs = await assembleInputs(stores.workspaces, ctx.requirementId, identity.snapshot ? [] : ns.inputs ?? [],
      node.inputs ?? [], { room, ...inlineLimits(stores.config) })
    items.push(...inputs.items)
    let stagedDir: string | undefined
    let resumedInputDir: string | undefined
    const confirmedNodes = new Set(Object.values(host.state.nodes)
      .filter((item) => item.status === 'succeeded' && host.graph?.get(item.id)?.def.kind === 'human').map((item) => item.id))
    const decisions = new Map(confirmedNodes.size ? (await stores.attention.list({ requirementId: ctx.requirementId }))
      .filter((item) => item.runId === ctx.runId && confirmedNodes.has(item.nodeId) && (!item.kind || item.kind === 'node'))
      .map((item) => [item.nodeId, item]) : [])
    const humanDecisions = (await withAttentionStaleness(stores, [...decisions.values()]))
      .filter((item) => item.answeredAt && (item.answeredBy?.type === 'human' || byResumeWhen(item)) && !item.handedBack && item.decision !== 'cancelled' && item.decision !== 'reject')
      .map(({ nodeId, requestId, ask, decision, answer, note, answeredBy, answeredAt, boundTo, stale }) => ({
        nodeId, requestId, ask, decision, answer, note, answeredBy, answeredAt, boundTo, stale,
        ...(answeredBy?.type === 'human' && answeredBy.id === 'auto-approve' ? { simulated: true } : {}),
      }))
    const decisionsText = humanDecisions.length ? `本运行已确认的人工决策（平台审计记录，优先于历史草稿；仅适用于对应节点和输入版本。stale 或 simulated 不代表真实当前授权）：\n${JSON.stringify(humanDecisions)}` : ''
    if (decisionsText) add('prompt', '已确认的人工决策', decisionsText)
    const context = { nodeId: node.id, at: host.timestamp(), budgetTokens, totalTokens: items.filter((item) => item.included).reduce((sum, item) => sum + item.tokens, 0), items }
    await stores.runs.saveContext(host.state.runId, context)
    await host.emit('context.assembled', context, node.id)
    const priorOutputs = ns.outputs.length || node.session !== 'resume' ? ns.outputs
      : ((await stores.events.read(host.state.runId, { nodeId: node.id, types: ['node.finished'] })).at(-1)?.data as EventPayloads['node.finished'] | undefined)?.outputs ?? []
    // 远端要改代码就得有独立工作区：挑设备时就按这个找，不等派过去才发现开不了
    const chain = harnessSelectors(base).map((selector) => node.repo && !identity.snapshot && isRemoteTarget(selector.target)
      ? { ...selector, target: { ...selector.target, workspace: 'worktree' as const } } : selector)
    // Lead 回合有人在等：不排队，额度用完直接回话，不在后台干等
    const interactive = host.state.workflowId === 'lead'
    const strategy = host.override ? 'ordered' : stores.config.scheduling?.strategy ?? 'auto'
    const queue = dispatchQueue(stores.meshonalDir)
    queue.configure(stores.config.scheduling?.limits)
    const startWaiting = async (waiting: DispatchWait) => {
      ns.waiting = waiting
      await host.emit('dispatch.waiting', waiting, node.id)
    }
    let previous = ''
    // 整条链都没接住时把每一环的原因都报出来：只报最后一个"不可用"会盖住真正的根因（例如首选登录过期）。
    const skipped: string[] = []
    delete ns.usage
    let carryOn = false
    const survey = () => surveyOptions(chain, {
      meshonalDir: stores.meshonalDir, role: node.role, quotaFloorPct: stores.config.route?.quotaGuard?.fallbackBelowPct,
      session: carryOn || node.session === 'resume' || resumeAfter !== undefined ? ns.sessionRef?.harness : undefined,
      resolve: selector => resolveHarnessSelector(selector, stores.config, harnesses, host.deps.bridge, host.deps.resolveRemoteHarness),
    })
    let remaining = await survey()
    let hasHealthyOption = remaining.some((option) => !option.cooling)
    // 这一轮已经试过或跳过的候选，写进派活记录
    let passed: DispatchCandidate[] = []
    // 限流、服务暂不可用、连接中断过一会儿自己会好：整条链都没接住时按配置的间隔等一等再从头试，
    // 不把这类失败直接变成节点失败交给人点"再试一次"。
    const backoff = stores.config.retry?.transientBackoffMs ?? []
    const resetWaitMs = interactive ? 0 : (stores.config.scheduling?.resetWaitMinutes ?? DEFAULT_RESET_WAIT_MINUTES) * 60_000
    let waits = 0
    let resetWaits = 0
    let transient: string | undefined
    let lastKind: string | undefined
    // 本轮每个可等待的失败各记一项：厂商给了恢复时间就是熔断解除的时刻（已含宽限），没给是 undefined。
    const resets: Array<number | undefined> = []
    const soonestReset = (): number | undefined => {
      const known = resets.filter((at): at is number => at !== undefined)
      return known.length ? Math.min(...known) : undefined
    }
    const resetHint = async (kind: string, message: string, harnessId: string, builtin: boolean): Promise<RetryAtHint | undefined> => {
      if (!isTransientEnvFailure(kind)) return undefined
      const parsed = parseRetryAt(message)
      if (parsed || kind !== '额度用完或被限流' || !builtin) return parsed
      // 自带订阅的报错常常不写几点恢复：配额快照里已用尽窗口的重置时间就是答案。
      const at = await quotaResetAt(stores.meshonalDir, harnessId)
      return at !== undefined && at - Date.now() <= MAX_RESET_WAIT_MS ? { at, source: 'quota' } : undefined
    }
    const reopenAt = (entry: HarnessHealthEntry) => entry.resetAt && entry.openUntil ? Date.parse(entry.openUntil) : undefined
    const resetNote = (reset?: RetryAtHint) => reset ? `（预计 ${formatResetAt(reset.at)}）` : ''
    /** 这个候选这一轮不用了：记下原因，接着看下一个。 */
    const giveUp = (option: DispatchOption, reason: string, kind?: string, reopen?: number) => {
      previous = reason
      skipped.push(reason)
      passed.push({ harness: option.facts.harness, model: option.facts.model, provider: option.facts.provider, position: option.position, excluded: reason.slice(0, 300) })
      lastKind = kind
      if (!kind || !isTransientEnvFailure(kind)) return
      transient ??= kind
      resets.push(reopen)
    }
    const nextWait = (): { ms: number; resetAt?: number; note: string } | undefined => {
      if (!transient || host.signal.aborted) return undefined
      const fixed = backoff[waits]
      const resetAt = soonestReset()
      // 等到熔断解除之后再从头试；多留 100ms，免得计时器提前一点点醒来时熔断还没过期
      const ms = resetAt === undefined ? undefined : Math.max(0, resetAt - Date.now()) + 100
      const turn = () => `（第 ${++waits}/${backoff.length} 次）`
      // 每一环都报了恢复时间：等到最早那个，等不起就停下写明几点恢复；报错里的时间可能一再往后挪，最多等三回。
      if (ms !== undefined && resets.every((at) => at !== undefined)) {
        if (fixed !== undefined && ms <= Math.max(...backoff)) return { ms, resetAt, note: turn() }
        return ms <= resetWaitMs && resetWaits < 3 ? { ms, resetAt, note: `（到点自动继续，第 ${++resetWaits}/3 次）` } : undefined
      }
      if (fixed === undefined) return undefined
      return ms !== undefined && ms < fixed ? { ms, resetAt, note: turn() } : { ms: fixed, note: turn() }
    }
    const waitAndRestart = async (): Promise<boolean> => {
      const wait = nextWait()
      if (!wait) return false
      const when = wait.resetAt === undefined ? '' : `预计 ${formatResetAt(wait.resetAt)}，`
      await host.emit('log', { level: 'warn', message: `${transient}，${when}${Math.ceil(wait.ms / 1000)} 秒后重试${wait.note}：${skipped.join('；')}` }, node.id)
      const now = Date.now()
      await startWaiting({ kind: 'recovery', reason: transient!, since: new Date(now).toISOString(), until: new Date(now + wait.ms).toISOString() })
      await host.semaphore.yield(() => sleep(wait.ms, undefined, { signal: host.signal }), blockedSteps(host.graph, node.id))
      delete ns.waiting
      previous = ''
      skipped.length = 0
      transient = lastKind = undefined
      resets.length = 0
      passed = []
      remaining = await survey()
      hasHealthyOption = remaining.some((option) => !option.cooling)
      return true
    }
    /** 在还没试过的候选里排名次、等名额；排队期间每次有空位都按那一刻的负载重新排。 */
    const nextOption = async (): Promise<{ option: DispatchOption; ranked: DispatchCandidate[] }> => {
      let ranked: DispatchCandidate[] = []
      const ticket = queue.enter({
        entry: { title: node.title || node.id, role: node.role, runId: ctx.runId, nodeId: node.id },
        priority: interactive ? INTERACTIVE : blockedSteps(host.graph, node.id), signal: host.signal,
        pick: (load) => {
          ranked = rankCandidates(remaining.map((option) => option.facts), load, strategy)
          const { harness } = ranked[0]!
          return load(harness).full ? undefined : harness
        },
      })
      // 写事件失败也要先接住名额，再由最外层还回去
      try { if ('reason' in ticket) await startWaiting({ kind: 'slot', reason: ticket.reason, since: new Date().toISOString() }) }
      finally { slot = await ticket.slot }
      delete ns.waiting
      const option = remaining.find((item) => item.position === ranked[0]!.position)!
      remaining = remaining.filter((item) => item !== option)
      return { option, ranked }
    }
    // 进程中途退出时先在原执行器上重启一次；已经干了一半的接着原会话，不从头再来
    const relaunched = new Set<number>()
    let relaunch: Awaited<ReturnType<typeof nextOption>> | undefined
    for (;;) {
      host.signal.throwIfAborted()
      if (!relaunch) {
        slot?.release()
        if (!remaining.length) {
          if (await waitAndRestart()) continue
          const message = skipped.join('；')
          const kind = lastKind ?? harnessEnvFailure(message)
          throw new Error(kind ? withEnvHint(message, kind, soonestReset()) : message)
        }
      }
      const { option, ranked } = relaunch ?? await nextOption()
      relaunch = undefined
      const { selector, position: index } = option
      const circuitTarget = option.target
      const assignee = { role: node.role, harness: option.facts.harness, model: selector.model }
      const circuit = await checkHarnessCircuit(stores.meshonalDir, circuitTarget)
      // 厂商明说了几点恢复：期间一律不打，免得被风控。其余熔断有健康候选时先不碰；都试过了，可能已经自己好了的再试一次。
      if (circuit.open && (circuit.resetAt !== undefined || (hasHealthyOption && !worthLastTry(circuit.entry?.lastKind)))) {
        const reason = `${selector.harness} 处于熔断冷却（${coolingNote(circuit)}）`
        giveUp(option, reason, circuit.entry?.lastKind, circuit.resetAt)
        await host.emit('log', { level: 'warn', message: `熔断跳过 ${selector.harness}：${reason}` }, node.id)
        continue
      }
      if (previous) await host.emit('log', { level: 'warn', message: `切换 harness → ${selector.harness}：${previous}` }, node.id)
      let resolved: ReturnType<typeof resolveHarnessSelector>
      try {
        resolved = resolveHarnessSelector(selector, stores.config, harnesses, host.deps.bridge, host.deps.resolveRemoteHarness)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const kind = harnessEnvFailure(message)
        if (!kind) throw error
        const reset = await resetHint(kind, message, selector.harness, false)
        const health = await recordHarnessFailure(stores.meshonalDir, circuitTarget, kind, message, undefined, reset)
        giveUp(option, `${selector.harness} ${kind}${resetNote(reset)}：${message}`, kind, reopenAt(health))
        continue
      }
      const { harness, model, provider, modelConfig, pairing } = resolved
      const resolvedTarget = { harness: isRemoteTarget(selector.target) ? circuitTarget.harness : harness.id, provider: provider?.id ?? selector.provider, model: model ?? selector.model }
      // 内置适配器没有本机进程；桥接上游不在其直连 provider 列表中。
      const available = harness.id === 'native' && pairing?.mode === 'bridge'
        ? { ok: true, reason: undefined }
        : await harness.available().catch((error: unknown) => ({ ok: false, reason: String(error) }))
      if (!available.ok) {
        const reason = available.reason ?? `${selector.harness} unavailable`
        giveUp(option, reason, harnessEnvFailure(reason) === DEVICE_UNAVAILABLE ? DEVICE_UNAVAILABLE : undefined)
        continue
      }
      await host.emit('dispatch.decided', { position: index, strategy, candidates: [...ranked, ...passed], ...(slot!.waitedMs > 1000 ? { waitedMs: slot!.waitedMs } : {}) }, node.id)
      const continuing = carryOn || node.session === 'resume' || resumeAfter !== undefined
      carryOn = false
      const sessionId = continuing && harness.capabilities?.resume && ns.sessionRef?.harness === harness.id ? ns.sessionRef.sessionId : undefined
      // 产物清单只对自己交产出的 agent 节点有意义；评审作者的提示词里已经有评审对象和意见
      const history = producesOutputs && node.session === 'resume' && !harness.capabilities?.resume
        ? `该 harness 不支持续聊，本次使用新会话。上一轮产物清单：\n${priorOutputs.length ? priorOutputs.map((ref) => `${ref.workspace}/${ref.path} (version ${ref.version ?? 'latest'})`).join('\n') : '（无已登记产物）'}` : ''
      const format = schema ? structuredFormat(schema, harness.capabilities?.structuredOutput) : ''
      const remote = harness.id.startsWith('remote:')
      if (!remote) {
        // 续聊不重发内联正文；即使原本会内联，这一轮也得能读到重新冻结的版本。
        if (sessionId && inputs.frozenFiles.length) {
          resumedInputDir ??= await stageInputs(stores.meshonalDir, ctx.runId, inputs.frozenFiles)
        } else if (inputs.deferred.length) {
          stagedDir ??= await stageInputs(stores.meshonalDir, ctx.runId, inputs.deferred)
        }
      }
      const snapshot = identity.snapshot
      const inputDir = remote ? undefined : snapshot ? join(stores.meshonalDir, snapshot.dir, 'files') : sessionId ? resumedInputDir : stagedDir
      const location = remote ? '按文末「远端下发输入文件」的本机路径读取' : `冻结输入目录：${inputDir}`
      const inputIndex = inputs.index.length ? `以下输入没有附全文，按任务需要自己读（${location}，不要读公共存放区的当前副本）：\n${inputs.index.map(item => manifestLine(inputDir || '', item)).join('\n')}` : ''
      const workspace = remote ? '交付位置见设备下发的产物目录' : `公共存放区：${ctx.workspaceDir}`
      const deliveryPrompt = snapshot ? remote ? `只评审下发的冻结材料：${location}` : snapshotPrompt(stores.meshonalDir, snapshot)
        : `${workspace}，需要产出的文件：${(node.outputs ?? []).map(o => o.path).join(', ')}，写权限：角色 ${JSON.stringify(profile.writeScope)} 与节点 ${JSON.stringify(node.writeScope ?? profile.writeScope)} 的交集；运行脚本、测试生成的文件也算你的写入，写到范围外会判越界。`
      const finalNote = inputs.hasFinal ? '标为最终版的文档已定稿，以这些版本为准。' : ''
      const attachedNote = inputs.inlinePaths.length ? `上文已附全文的输入（${inputs.inlinePaths.join(', ')}）不用为了了解内容再读文件，要修改时照常先读。` : ''
      const fullPrompt = [brief, deliveryPrompt, decisionsText, completion, finalNote, ...inputs.inline, attachedNote, inputIndex,
        skills, ...summaries, lessonText, knowledgeTools, format, history, retryNote].filter(Boolean).join('\n\n')
      const versions = sessionId && inputs.frozenFiles.length ? `当前冻结输入（${location}；版本和之前不同时按此清单重读，不要读公共存放区的当前副本）：\n${inputs.frozenFiles.map(file => `- ${join(inputDir ?? '', file.path)}（${file.label}）`).join('\n')}` : ''
      const requestPrompt = sessionId ? ['这是同一会话的下一轮：仍须遵守本节点的约束。', brief, deliveryPrompt, versions,
        decisionsText, completion, format, retryNote].filter(Boolean).join('\n\n') : fullPrompt
      let sentItems = items
      if (history) {
        const historyItem: ContextItem = { id: `history-${index}`, source: 'history', title: '上一轮产物清单', tokens: estimateTokens(history), included: true }
        const resumedContext = { ...context, at: host.timestamp(), items: [...items, historyItem], totalTokens: context.totalTokens + historyItem.tokens }
        sentItems = resumedContext.items
        await stores.runs.saveContext(host.state.runId, resumedContext)
        await host.emit('context.assembled', resumedContext, node.id)
      } else if (sessionId) {
        // 账本如实记：起始上下文在原会话历史里，这一轮只重发角色说明和任务
        const resent = (item: ContextItem) => item.source === 'role' || (item.source === 'prompt' && item.title === node.title)
        const resumedItems: ContextItem[] = [...items.map((item) => resent(item) || !item.included ? item : { ...item, included: false, reason: '已在原会话历史里，本轮不重发' }),
          { id: `history-${index}`, source: 'history', title: `续用原会话 ${sessionId}`, tokens: 0, included: true, reason: '历史 token 以 harness 报告的用量为准' }]
        const resumedContext = { ...context, at: host.timestamp(), items: resumedItems, totalTokens: resumedItems.filter((item) => item.included).reduce((sum, item) => sum + item.tokens, 0) }
        sentItems = resumedItems
        await stores.runs.saveContext(host.state.runId, resumedContext)
        await host.emit('context.assembled', resumedContext, node.id)
      }
      const writeScope = intersectWriteScopes(profile.writeScope, node.writeScope)
      const actor: Actor = { type: 'agent', role: node.role, harness: harness.id, model }
      const request: HarnessRequest = { prompt: requestPrompt, cwd, model, effort: selector.effort, provider,
        modelConfig: modelConfig ? { price: modelConfig.price, contextWindow: modelConfig.contextWindow } : undefined,
        systemAppend: profile.instructions, timeoutMs: node.timeoutMs,
        resultSchema: harness.capabilities?.structuredOutput ? schema : undefined,
        sessionId,
        readOnly: identity.snapshot ? true : undefined,
        tools: { writeScope: identity.snapshot ? [] : writeScope, allowBash: !identity.snapshot && profile.allowBash === true },
        signal: node.timeoutMs ? AbortSignal.any([host.signal, AbortSignal.timeout(node.timeoutMs)]) : host.signal,
      }
      let repairStarted = false
      let callFailure: unknown
      // 本次调用里 agent 是否已经开始干活（回复或调用工具）：没开始就失败，多半是原会话续不上
      let progressed = false
      const mailbox = nodeSession(stores, ctx.runId, node.id)
      let delivery: Awaited<ReturnType<typeof mailbox.close>>
      let correcting = false
      const invokeOnce = async (request: HarnessRequest, repair = 0, dialogue = false): Promise<HarnessResult> => {
        repairStarted ||= repair > 0
        progressed = false
        const requestPrompt = request.prompt
        let callUsage: Usage | undefined
        const transcript = join(runDir(stores.meshonalDir, host.state.runId), 'transcripts', `${node.id}.jsonl`)
        await assertNoSymlinks(stores.meshonalDir, transcript)
        await mkdir(dirname(transcript), { recursive: true })
        const env: Record<string, string> = {
          MESHONAL_ROLE: node.role, MESHONAL_NODE: node.id, MESHONAL_NODE_ID: node.id,
          MESHONAL_KB_BASES: JSON.stringify(spec?.bases ?? []), MESHONAL_WORKSPACE: ctx.workspaceDir,
          MESHONAL_RUN_ID: host.state.runId, MESHONAL_REQ: ctx.requirementId, MESHONAL_TRANSCRIPT: transcript,
          ...(inputDir ? { MESHONAL_FROZEN_INPUT_DIR: inputDir } : {}),
          ...(remote && snapshot ? { MESHONAL_INPUT_SNAPSHOT: snapshot.dir, MESHONAL_INPUTS: JSON.stringify(snapshot.files.map(({ path, sha256 }) => ({ path, sha256 }))) }
            : inputs.files.length ? { MESHONAL_INPUTS: JSON.stringify(remote ? inputs.files : inputs.files.map(file => file.path)) } : {}),
          ...(node.outputs?.length ? { MESHONAL_EXPECTED_OUTPUTS: JSON.stringify(node.outputs.map((output) => output.path)) } : {}),
          ...(node.repo && !identity.snapshot ? { MESHONAL_REMOTE_REPO: '1' } : {}),
          ...(request.sessionId && ns.sessionRef?.deviceId ? { MESHONAL_SESSION_DEVICE: ns.sessionRef.deviceId } : {}),
        }
        const apiKey = pairing?.mode !== 'bridge' && provider?.apiKeyEnv ? resolveSecret(provider.apiKeyEnv) : undefined
        if (provider?.apiKeyEnv && apiKey) env[provider.apiKeyEnv] = apiKey
        const sandbox = await sandboxCall(host, cwd, harness.id, ctx, env, node.timeoutMs, directories, identity.snapshot)
        let finishGuard: FinishGuard
        try {
          const scope = repair ? { profile: [], node: [] } : { profile: profile.writeScope, node: node.writeScope }
          const projectFinish = await host.guard.begin({ ...scope,
            worktrees: [...(node.repo ? [cwd] : []), ...directories].map(path => relative(stores.projectDir, path)) })
          const finishes = [projectFinish]
          try {
            for (const directory of new Set([cwd, ...directories])) {
              if (directory !== stores.projectDir) finishes.push(await cwdGuard(host, directory).begin(scope))
            }
          } catch (error) { await Promise.all(finishes.map((finish) => finish())); throw error }
          finishGuard = async (idleAt) => {
            const results = await Promise.all(finishes.map((finish) => finish(idleAt)))
            return { paths: [...new Set(results.flatMap((result) => result.paths))], foreign: [...new Set(results.flatMap((result) => result.foreign ?? []))],
              action: 'flagged', ambiguous: results.some((result) => result.ambiguous) }
          }
        }
        catch (error) { await sandbox.dispose(); throw error }
        let finishOutputs: () => Promise<Array<{ path: string; sha256: string }>>
        try {
          const quarantine = node.strictOutputs ? join(stores.meshonalDir, 'quarantine', ctx.runId, node.id) : undefined
          if (quarantine) await assertNoSymlinks(stores.meshonalDir, quarantine)
          finishOutputs = await host.guard.watchOutputs(ctx.workspaceDir, node.outputs?.map((output) => output.path) ?? [], quarantine)
        } catch (error) {
          try { await finishGuard() } finally { await sandbox.dispose() }
          throw error
        }
        let invocation: Awaited<ReturnType<typeof startInvocation>>
        try {
          const recipe = await recordRecipe(host, node, cwd, { ...selector, harness: harness.id, model }, recalled && !recalled.holdout ? recalled.lessons.map(lesson => lesson.id) : [], task)
          invocation = await startInvocation(host, node.id, node.role, harness, selector, { model, effort: selector.effort, provider: provider?.id, pairing }, index, cwd, identity, recipe.recipeKey, repair || undefined)
        } catch (error) {
          try { await finishGuard(); await finishOutputs() } finally { await sandbox.dispose() }
          throw error
        }
        if (actor.type === 'agent') actor.invocationId = invocation.id
        const startedAt = Date.now()
        let reported: InvocationEnd['reported']
        let reportedSessionId: string | undefined
        let accepting: string | undefined
        let lastAssistant: string | undefined
        let steeredSeq: number | undefined
        const parentSignal = request.signal
        const turnAbort = new AbortController()
        const onParentAbort = () => turnAbort.abort(parentSignal?.reason)
        if (parentSignal?.aborted) onParentAbort()
        else parentSignal?.addEventListener('abort', onParentAbort, { once: true })
        let steerTimer: ReturnType<typeof setInterval> | undefined
        const stopSteerWatch = () => { if (steerTimer) { clearInterval(steerTimer); steerTimer = undefined } }
        const startSteerWatch = () => {
          if (steerTimer || turnAbort.signal.aborted) return
          steerTimer = setInterval(() => {
            if (turnAbort.signal.aborted || steeredSeq !== undefined) { stopSteerWatch(); return }
            void mailbox.peekSteer(invocation.id).then((seq) => {
              if (seq === undefined || turnAbort.signal.aborted || steeredSeq !== undefined) return
              steeredSeq = seq
              stopSteerWatch()
              turnAbort.abort(new Error(`人工插话 #${seq} 中断当前回合`))
            })
          }, 200)
          steerTimer.unref()
        }
        const toolStarts = new Map<string, number>()
        const spans = new ToolSpans()
        let eventChain = Promise.resolve()
        let eventError: unknown
        const redactBridge = <T>(value: T): T => redactValue(value, createRedactor(collectSecrets({ ...request, env })))
        const onEvent = (event: HarnessEvent): void => {
          if (event.type === 'tool_call' || (event.type === 'message' && event.role === 'assistant')) progressed = true
          event = redactBridge(event)
          const receivedAt = Date.now()
          if (event.type === 'tool_call') spans.add(event, receivedAt)
          eventChain = eventChain.then(async () => {
            if (event.type === 'started') {
              reported = { model: event.model, effort: event.effort, skills: event.skills }
              reportedSessionId = event.sessionId ?? reportedSessionId
              if (event.sessionId) {
                if (correcting && request.sessionId && request.sessionId !== event.sessionId) throw new BlockedError('执行器没有恢复原会话，已停止节点对话。')
                if (correcting && ns.sessionRef?.deviceId && event.deviceId && ns.sessionRef.deviceId !== event.deviceId) throw new BlockedError('远端会话切换了设备，已停止节点对话。')
                const deviceId = event.deviceId ?? (ns.sessionRef?.sessionId === event.sessionId ? ns.sessionRef.deviceId : undefined)
                ns.sessionRef = { harness: harness.id, sessionId: event.sessionId, ...(deviceId ? { deviceId } : {}) }
                const remotePinned = harness.id.startsWith('remote:') && Boolean(deviceId)
                if (!accepting && dialogue && producesOutputs && (host.deps.harnesses[harness.id] === harness || remotePinned) && !repair && !request.readOnly && harness.capabilities?.resume && !event.sessionId.includes('[REDACTED]')) {
                  await mailbox.open({ token: invocation.id, attempt: ns.attempts, sessionId: event.sessionId, harness: harness.id, ...(deviceId ? { deviceId } : {}) })
                  accepting = event.sessionId
                  startSteerWatch()
                }
              }
              await host.emit('harness.started', { harness: harness.id, model: event.model, sessionId: event.sessionId, contextWindow: modelConfig?.contextWindow, skills: event.skills }, node.id, actor)
            } else if (event.type === 'usage') {
              if (harness.capabilities?.usage) {
                const usage = priced(event.usage, modelConfig?.price)
                callUsage = addUsage(callUsage ?? { inputTokens: 0, outputTokens: 0 }, usage)
                await host.emit('harness.usage', usage, node.id, actor)
              }
            } else if (event.type === 'compacted') {
              const record = { ...event.record, nodeId: node.id }
              await stores.runs.saveCompaction(host.state.runId, record)
              await host.emit('context.compacted', record, node.id, actor)
            } else if (event.type === 'message') {
              if (event.role === 'assistant') lastAssistant = event.text
              if (event.role === 'system' && event.text.startsWith('原生结构约束已降级')) await host.emit('log', { level: 'warn', message: event.text }, node.id, actor)
              await host.emit('harness.message', { role: event.role, text: event.text }, node.id, actor)
            } else {
              if (event.phase === 'start' && event.callId) toolStarts.set(event.callId, receivedAt)
              const start = event.callId ? toolStarts.get(event.callId) : undefined
              const durationMs = event.durationMs ?? (event.phase === 'end' && start !== undefined ? receivedAt - start : undefined)
              if (event.phase === 'end' && event.callId) toolStarts.delete(event.callId)
              await host.emit('harness.tool_call', { tool: event.tool, input: event.input, output: event.output, ok: event.ok, phase: event.phase, callId: event.callId, durationMs }, node.id, actor)
            }
          }).catch((error: unknown) => { eventError ??= error })
        }
        let result: HarnessResult | undefined
        let failure: unknown
        let route: Awaited<ReturnType<NonNullable<EngineDeps['bridge']>['open']>> | undefined
        let reservations: string[] = []
        let callStarted = false
        let recorder: ReturnType<typeof invocationRecorder> | undefined
        const scope = { role: node.role, requirementId: ctx.requirementId }
        const policies = (stores.config.budgetPolicies ?? []).filter(policy => policyMatchesScope(policy, scope))
        const inputEstimate = estimateTokens(requestPrompt) + estimateTokens(profile.instructions)
        const outputEstimate = 2048
        const price = modelConfig?.price
        const costEstimate = price ? (inputEstimate * price.input + outputEstimate * price.output) / 1_000_000 : 0
        try {
          if (policies.length) {
            const unpriced = policies.find(policy => policy.hardStop !== false && policy.maxCostUsd !== undefined && !price && harness.id !== 'mock')
            const budget = unpriced ? undefined : await reserveScopedBudget(stores.meshonalDir, policies, { ...scope, estimatedTokens: inputEstimate + outputEstimate, estimatedCostUsd: costEstimate })
            if (!budget?.allowed) {
              const exhausted = unpriced ?? policies.find(policy => policy.id === budget?.exhaustedPolicyId)
              if (exhausted) await host.emit('budget.policy_exhausted', { policyId: exhausted.id, scopeKind: exhausted.scope.kind, period: exhausted.period }, node.id)
              throw new BlockedError(unpriced ? `预算策略 ${unpriced.id} 要求可预估的模型价格` : budget?.reason ?? '跨运行预算拒绝调用')
            }
            reservations = budget.reservationIds
            for (const [index, reservationId] of reservations.entries()) {
              await host.emit('budget.reserved', { policyId: policies[index]!.id, reservationId, estimatedTokens: inputEstimate + outputEstimate, estimatedUsd: costEstimate }, node.id)
            }
            for (const { policyId, ratio } of budget.warnings) await host.emit('log', { level: 'warn', message: `预算策略 ${policyId} 已达到 ${Math.round(ratio * 100)}%` }, node.id)
          }
          await host.emit('harness.message', { role: 'user', text: redactBridge(requestPrompt) }, node.id, actor)
          request = { ...request, sandbox, env, signal: turnAbort.signal }
          if (pairing?.mode === 'bridge') {
            route = await host.deps.bridge!.open(provider!, pairing.protocol!, { model, effort: selector.effort, signal: request.signal, privacy: stores.config.bridge?.privacy })
            request.provider = route.provider
            Object.assign(env, route.env)
          }
          callStarted = true
          recorder = invocationRecorder(invocation, request, stores)
          const invokeAdapter = () => harness.run(request, onEvent)
          result = await recorder.observe(() => stores.kb ? host.guard.system(['.meshonal/knowledge/queries.jsonl'], invokeAdapter) : invokeAdapter())
        } catch (error) { failure = error }
        finally {
          stopSteerWatch()
          parentSignal?.removeEventListener('abort', onParentAbort)
          try { await route?.close() } catch (error) { failure ??= error }
          try { await sandbox.dispose() } catch (error) { failure ??= error }
        }
        if (result) result = redactBridge(result)
        if (failure) {
          if (failure instanceof Error) failure.message = redactBridge(failure.message)
          else failure = redactBridge(String(failure))
        }
        await eventChain
        if (recorder) {
          try {
            if (!recorder.context.steps.length) {
              const step = recorder.begin({ model: reported?.model ?? request.model ?? '', messages: [
                ...(request.systemAppend ? [{ role: 'system' as const, content: request.systemAppend }] : []),
                { role: 'user', content: request.prompt },
              ], responseSchema: request.resultSchema }, 'agent', invocation.at)
              step.warning = request.sessionId ? '续聊只捕获本轮增量，执行器的历史不可见' : '已记录交给执行器的内容，内部追加的上下文不可见'
              recorder.finish(step, { role: 'assistant', content: result?.finalText ?? lastAssistant ?? '' }, result?.usage ?? callUsage, failure ? String(failure) : undefined, Date.now() - startedAt)
            }
            if (!repair) recorder.recordItems(redactBridge(sentItems))
            await saveInvocationContext(stores.meshonalDir, host.state.runId, invocation.id, recorder.context)
          } catch {
            await host.emit('log', { level: 'warn', message: '本次上下文快照未保存，评测只能查看调用事件。' }, node.id, actor)
          }
        }
        let invocationFailure: unknown = failure ?? eventError
        try {
          try {
            delivery = accepting ? await mailbox.close(invocation.id) : undefined
            if (delivery) correcting = true
            if (result?.finalText && result.finalText !== lastAssistant) await host.emit('harness.message', { role: 'assistant', text: result.finalText }, node.id, actor)
          } catch (error) { eventError ??= error }
          let violation: Awaited<ReturnType<typeof finishGuard>>
          // 远端的工具事件要等轮询才到，时间对不上本机文件；它的产物落盘前已经按写权限核对过
          const phased = harness.capabilities?.toolPhases && !remote
          try { violation = await finishGuard(phased ? (times) => spans.idleAt(times) : undefined) } catch (error) { await finishOutputs(); throw error }
          const untracked = await finishOutputs()
          if (node.strictOutputs && untracked.length) await host.emit('guard.violation', { rule: 'output-contract', paths: untracked.map((item) => item.path), action: 'reverted' }, node.id, actor)
          else for (const item of untracked) await host.emit('artifact.untracked', item, node.id, actor)
          const patch = await saveWorktreeDiff(host, node.id, ns, undefined, actor)
          if (patch !== undefined && !identity.snapshot) await recordGateEdits(host, node.id, patch, actor)
          if (violation.foreign?.length) await host.emit('log', { level: 'info', message: `这些文件在执行期间变了，但不是本节点改的：${listPaths(violation.foreign)}` }, node.id)
          if (violation.paths.length) {
            await host.emit('guard.violation', { rule: violation.ambiguous ? 'concurrent-write' : 'writeScope', paths: violation.paths, action: violation.action }, node.id, violation.ambiguous ? { type: 'system', id: 'engine' } : actor)
            throw new BlockedError(`写权限越界：${violation.paths.join(', ')}`)
          }
          host.signal.throwIfAborted()
          if (eventError) throw eventError
          const steered = steeredSeq !== undefined && Boolean(delivery) && !host.signal.aborted && !parentSignal?.aborted
          const actualSession = result?.sessionId ?? reportedSessionId ?? (steered ? accepting : undefined)
          if ((delivery && actualSession !== accepting) || (correcting && request.sessionId && actualSession !== request.sessionId)) throw new BlockedError('执行器切换了会话，已停止纠偏，不会把消息转给其他会话。')
          if (steered) {
            await host.emit('log', { level: 'info', message: `已按人工插话 #${steeredSeq} 中断当前回合，准备在原会话切入新指令。` }, node.id, actor)
            invocationFailure = `人工插话 #${steeredSeq} 中断当前回合`
          } else if (failure || !result?.ok) {
            previous = failure instanceof Error ? failure.message : String(failure ?? result?.error ?? 'harness failed')
            invocationFailure = previous
            callFailure = failure instanceof Error ? failure : new Error(previous)
            throw callFailure
          }
          if (actualSession) ns.sessionRef = { harness: harness.id, sessionId: actualSession, ...(ns.sessionRef?.deviceId ? { deviceId: ns.sessionRef.deviceId } : {}) }
          if (harness.capabilities?.usage && result?.usage) {
            const usage = priced(result.usage, modelConfig?.price)
            const delta = { inputTokens: Math.max(0, usage.inputTokens - (callUsage?.inputTokens ?? 0)), outputTokens: Math.max(0, usage.outputTokens - (callUsage?.outputTokens ?? 0)),
              ...(usage.cachedTokens !== undefined ? { cachedTokens: Math.max(0, usage.cachedTokens - (callUsage?.cachedTokens ?? 0)) } : {}),
              ...(usage.costUsd !== undefined ? { costUsd: Math.max(0, usage.costUsd - (callUsage?.costUsd ?? 0)) } : {}) }
            if (!callUsage || delta.inputTokens || delta.outputTokens || delta.cachedTokens || delta.costUsd) await host.emit('harness.usage', delta, node.id, actor)
            callUsage = usage
          }
          if (!harness.capabilities?.usage || !callUsage) {
            const inputTokens = estimateTokens(profile.instructions) + estimateTokens(requestPrompt)
            const outputTokens = estimateTokens(result?.finalText ?? lastAssistant ?? '')
            const price = modelConfig?.price
            const estimated = { inputTokens, outputTokens, ...(price ? { costUsd: (inputTokens * price.input + outputTokens * price.output) / 1_000_000 } : {}), note: 'estimated' }
            callUsage = { inputTokens, outputTokens, ...(estimated.costUsd !== undefined ? { costUsd: estimated.costUsd } : {}) }
            await host.emit('harness.usage', estimated, node.id, actor)
          }
          if (steered) return { ok: true, finalText: result?.finalText ?? lastAssistant ?? '', sessionId: actualSession ?? request.sessionId, usage: callUsage }
          return { ...result!, sessionId: result!.sessionId ?? reportedSessionId ?? request.sessionId, usage: callUsage }
        } catch (error) { invocationFailure = error; throw error }
        finally {
          callUsage ??= result?.usage ? priced(result.usage, modelConfig?.price) : undefined
          await settleScopedBudget(stores.meshonalDir, reservations, {
            tokens: !callStarted ? 0 : callUsage ? callUsage.inputTokens + callUsage.outputTokens : inputEstimate + outputEstimate,
            costUsd: callStarted ? callUsage?.costUsd ?? costEstimate : 0,
          })
          if (callUsage) ns.usage = addUsage(ns.usage ?? { inputTokens: 0, outputTokens: 0 }, callUsage)
          await host.save()
          const steeredOutcome = steeredSeq !== undefined && Boolean(delivery) && !host.signal.aborted && !parentSignal?.aborted
          await host.emit('invocation.finished', { id: invocation.id, outcome: host.signal.aborted || steeredOutcome ? 'cancelled' : invocationFailure ? 'error' : 'ok',
            error: invocationFailure ? String(invocationFailure instanceof Error ? invocationFailure.message : invocationFailure) : undefined,
            usage: callUsage ?? result?.usage, sessionId: result?.sessionId ?? reportedSessionId ?? request.sessionId, reported, durationMs: Date.now() - startedAt }, node.id, actor)
        }
      }
      const invokeWithDialogue = async (initial: HarnessRequest, repair = 0): Promise<HarnessResult> => {
        let result = await invokeOnce(initial, repair, true)
        let wait = false
        for (;;) {
          const sessionId = result.sessionId
          if (!delivery && !wait) return result
          if (!sessionId) throw new BlockedError('执行器没有返回原会话，不能投递纠偏消息。')
          const next = delivery ?? await slot!.yield(() => mailbox.wait({ sessionId, attempt: ns.attempts, harness: harness.id, ...(ns.sessionRef?.deviceId ? { deviceId: ns.sessionRef.deviceId } : {}) }, request.signal!, phase =>
            host.emit('log', { level: 'info', message: sessionWaitLog[phase] }, node.id, sessionClock)))
          delivery = undefined
          if (!next || 'release' in next.input) return result
          const current = await stores.runs.get(ctx.runId)
          request.signal!.throwIfAborted()
          if (current?.status !== 'running' || current.nodes[node.id]?.status !== 'running' || (host.budget && !await host.budget.check())) throw new BlockedError(`纠偏 #${next.seq} 未执行：节点已停止、过期或预算已用尽。`)
          wait = next.input.waitForReply
          const prompt = [`节点纠偏 #${next.seq}：`, next.input.text, '在本任务原有权限与完成标准内继续。', format, completion].filter(Boolean).join('\n')
          result = await invokeOnce({ ...initial, sessionId, prompt }, 0, true)
        }
      }
      // 跑完缺必需产物时在原会话里追问补交，不直接判失败：多半是漏写或写错位置，人来处理也只是让 agent 再写一次。
      // 追问次数同结构化修正（output.repairs）；仍缺就判失败，并带上 agent 最后的说明。
      const requireOutputs = async (first: HarnessResult) => {
        const required = (node.outputs ?? []).filter((output) => output.required !== false)
        if (!required.length) return
        const missing = async () => {
          const present = await listFiles(ctx.workspaceDir, ['**'], { ignore: [] })
          return required.filter((output) => !present.some((path) => matchGlob(output.path, path))).map((output) => output.path)
        }
        let last = first
        for (let round = 1, gaps = await missing(); gaps.length; round++, gaps = await missing()) {
          if (round > (stores.config.output?.repairs ?? 2)) {
            const note = last !== first && last.finalText.trim() ? `；agent 的说明：${last.finalText.trim().slice(0, 600)}` : ''
            throw new FailureError(`缺少必需产物：${gaps.join('、')}（已让 agent 补交 ${round - 1} 次${note}）`, 'output.missing', gaps.join(','))
          }
          await host.emit('log', { level: 'warn', message: `缺少必需产物 ${gaps.join('、')}，让 agent 补交（第 ${round} 次）` }, node.id)
          const ask = `你还没有交付必需产物：${gaps.join('、')}。把它们写进公共存放区 ${ctx.workspaceDir}（路径相对这个目录），写完就结束。内容以你刚才的结论为准，不要重做整个任务；确实写不了（例如超出写权限、缺少输入）就在最终回复里说明原因。`
          const resumable = harness.capabilities?.resume && ns.sessionRef?.harness === harness.id
          last = await invokeOnce({ ...request, prompt: resumable ? ask : [requestPrompt, `你上一轮的最终回复：\n${last.finalText.slice(-4000)}`, ask].join('\n\n'),
            sessionId: resumable ? ns.sessionRef!.sessionId : undefined })
        }
      }
      // 原会话续不上（过期、换了目录、原来那台设备离线）时改用新会话重发完整上下文，不因续接失败判节点失败
      const invokeFirst = async (request: HarnessRequest, repair = 0): Promise<HarnessResult> => {
        if (!request.sessionId || repair) return invokeWithDialogue(request, repair)
        try { return await invokeWithDialogue(request, repair) } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const kind = harnessEnvFailure(message)
          if (progressed || correcting || error !== callFailure || request.signal?.aborted || (kind && kind !== DEVICE_UNAVAILABLE)) throw error
          await host.emit('log', { level: 'warn', message: `续接原会话 ${request.sessionId} 失败，改用新会话重发完整上下文：${message.slice(0, 300)}` }, node.id)
          const resent = { ...context, at: host.timestamp() }
          sentItems = resent.items
          await stores.runs.saveContext(host.state.runId, resent)
          await host.emit('context.assembled', resent, node.id)
          return invokeWithDialogue({ ...request, sessionId: undefined, prompt: fullPrompt })
        }
      }
      try {
        const invokeStartedAt = Date.now()
        const result = schema ? await runStructured(harness, request, schema, {
          repairs: stores.config.output?.repairs,
          repairNote: completion || undefined,
          invoke: invokeFirst,
          validate: data => [...completionErrors(node.completion ?? [], data), ...(validateOutput?.(data) ?? [])],
          onInvalid: event => host.emit('output.invalid', event, node.id, actor),
          onRepaired: event => host.emit('output.repaired', event, node.id, actor),
        }) : await invokeFirst(request)
        await recordHarnessSuccess(stores.meshonalDir, circuitTarget, Date.now() - invokeStartedAt)
        if (resolvedTarget.provider !== circuitTarget.provider || resolvedTarget.model !== circuitTarget.model) {
          await recordHarnessSuccess(stores.meshonalDir, resolvedTarget, Date.now() - invokeStartedAt)
        }
        if (producesOutputs) await requireOutputs(result)
        const data = schema ? result.structured : result.structured ?? result.finalText
        ns.summary = resultSummary(typeof data === 'string' ? extractJsonBlock(result.finalText) ?? data : data, result.finalText)
        if (producesOutputs && !interactive) {
          // 说的可能是重试前做的事，查整个节点的调用记录
          const unproven = await unverifiedClaims(result.finalText, async () => (await stores.events.read(host.state.runId, { nodeId: node.id, types: ['harness.tool_call'] }))
            .map((event) => event.data as EventPayloads['harness.tool_call']))
          if (unproven.length) await host.emit('claim.unverified', { claims: unproven.map((claim) => claim.snippet), missingEvidence: unproven.map((claim) => claim.reason!) }, node.id, actor)
        }
        if (node.completion?.length) {
          const checked = checkCompletion(node.completion, data)
          ns.checks = checked.checks
          await host.emit('node.checks', checked, node.id, actor)
          if (checked.unmet.length) throw new FailureError(`完成标准未满足：${checked.unmet.join('、')}`, 'completion.unmet', checked.unmet.join(','))
        }
        await recordDispatch(stores.meshonalDir, assignee, true)
        return { data, actor }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // 只有调用期的环境类失败（登录、额度、服务、进程）才换 harness；完成标准、越界、修正后的结构失败照常算节点失败。
        const kind = error === callFailure && !host.signal.aborted && !repairStarted && !(error instanceof FailureError) && !(error instanceof BlockedError) ? harnessEnvFailure(message) : undefined
        // 登录、额度、断线是一时的，由熔断和额度那几项管；平台自己的报错也不赖它；活没干好才算它的成绩
        const outage = error === callFailure ? harnessEnvFailure(message) : undefined
        const blame = !host.signal.aborted && (error instanceof FailureError || (error === callFailure && (!outage || worthBlaming(outage))))
        if (blame) await recordDispatch(stores.meshonalDir, assignee, false)
        if (correcting && error === callFailure) throw new BlockedError(`原会话纠偏未完成，不切换执行器：${message}`)
        if (!kind) throw error
        const reset = await resetHint(kind, message, harness.id, pairing?.mode === 'builtin')
        const health = await recordHarnessFailure(stores.meshonalDir, circuitTarget, kind, message, undefined, reset)
        if (resolvedTarget.provider !== circuitTarget.provider || resolvedTarget.model !== circuitTarget.model) {
          await recordHarnessFailure(stores.meshonalDir, resolvedTarget, kind, message, undefined, reset)
        }
        if (kind === AGENT_EXITED && !relaunched.has(index)) {
          relaunched.add(index)
          carryOn = progressed
          await host.emit('log', { level: 'warn', message: `${harness.id} 的进程退出了，重启后${carryOn ? '接着原会话' : ''}再试一次：${message}` }, node.id)
          previous = ''
          relaunch = { option, ranked }
          continue
        }
        giveUp(option, `${harness.id} ${kind}${resetNote(reset)}：${message}`, kind, reopenAt(health))
      }
    }
  }
  try { return await (acquireSlot ? host.semaphore.use(invoke, blockedSteps(host.graph, node.id)) : invoke()) }
  finally { slot?.release(); delete ns.waiting }
}

const RESUMABLE_FAILURES = new Set(['completion.unmet', 'output.missing', 'output.invalid'])

/**
 * 上一次执行只是没做完（完成标准未满足、缺产物、结构化结果不合格）时续原会话：读过的代码、试过的路都还在；
 * 超时、报错、同样的失败再次出现、中间成功过一次时换新会话，免得在坏掉或过时的上下文里打转。
 */
function resumableFailure(ns: NodeState): FailureRecord | undefined {
  const last = [...ns.failures ?? []].sort((a, b) => a.lastAt.localeCompare(b.lastAt)).at(-1)
  return last && last.attempt === ns.attempts - 1 && last.count === 1 && RESUMABLE_FAILURES.has(last.code) ? last : undefined
}

/** harness 报了 token 没报成本（或接别家 API 时丢掉了不可信的成本）时，按模型别名登记的价格算。 */
function priced(usage: Usage, price: ModelConfig['price']): Usage {
  if (usage.costUsd !== undefined || !price) return usage
  return { ...usage, costUsd: (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000 }
}
