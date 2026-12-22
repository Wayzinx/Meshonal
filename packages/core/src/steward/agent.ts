import { validateStewardRuntime } from './runtime.js'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Actor, ChatMessage, Usage } from '../types.js'
import type {
  Proposal,
  StewardCitation,
  StewardContextRef,
  StewardDelegation,
  StewardMessage,
  StewardPostRequest,
  StewardThread,
  StewardToolCall,
} from '../api.js'
import { addUsage } from '../insights/usage.js'
import { sha256 } from '../util/hash.js'
import { fromStewardMessage, stewardRecipeKey, type AgentTrace, type StewardLlmTurnRecord } from '../eval/trace.js'
import { ReplayRecorder, replayRedactor } from '../eval/replay-context.js'
import { traceToSuiteCase, type EvalCaseDifficulty, type EvalSuiteCase } from '../eval/suite.js'
import type { HybridGraderSpec } from '../eval/graders.js'
import {
  type StewardDeps,
  stewardId,
  stewardUserId,
  timestamp,
  StewardError,
  stewardActor,
  stewardName,
} from './contracts.js'
import { StewardStore } from './store.js'
import { StewardProposals } from './proposals.js'
import { StewardTools, type ToolContext, type StewardToolResult } from './tools.js'
import { delegationStatus, delegationTarget, type DelegationRecord } from './delegations.js'
import { offlineAnswer } from './offline.js'
import { recordAnswer } from './metrics.js'
import { stewardSuggestions } from './suggestions.js'
import { readStewardMemory } from './memory.js'
import { performStewardHandover, shouldTriggerHandover, sliceMessagesAfterHandover } from './handover.js'
import { runStewardDream, type DreamOutcome, type RunDreamOptions } from './dream.js'

const fallbackPrompt =
  '先给结论，然后最多 5 个要点。只根据工具结果陈述事实，每句事实带 [n]。写操作一律 propose，需求内部的事用 ask_lead，问节点怎么想的、给在跑的节点补话用 ask_node。一次只问一个澄清问题，最多 3 条后续建议。'
const maxToolRounds = 14
/** 同一套实现，两个身份（docs/design/46 §2）：开头先说清是谁、会话谁看得到。 */
const identityPrompt = (deps: StewardDeps) =>
  deps.identity === 'space'
    ? '身份：你是这个空间的总管。空间成员共享这些会话，谁都能看到、接着聊；只谈这个空间的事，成员的个人设备和私人会话你看不到，也不要打听。'
    : '身份：你是用户的私人管家。这些会话其他成员看不到；可以跨用户所在的空间查询，往任何空间写东西都要走提案。'
export function normalizeCitations(
  text: string,
  citations: StewardCitation[],
): { text: string; citations: StewardCitation[] } {
  const used: number[] = []
  const normalized = text.replace(/\[(\d+)\]/g, (_, raw: string) => {
    const n = Number(raw)
    if (n < 1 || n > citations.length) return ''
    if (!used.includes(n)) used.push(n)
    return `[${used.indexOf(n) + 1}]`
  })
  return { text: normalized, citations: used.map((n) => citations[n - 1]!) }
}
export class StewardAgent {
  readonly store: StewardStore
  readonly proposals: StewardProposals
  readonly tools: StewardTools
  readonly ready: Promise<void>
  private readonly jobs = new Map<string, Promise<StewardMessage>>()
  /** 每个会话正在写的那条回复：停止时中止模型请求或 harness 进程。 */
  private readonly replies = new Map<string, AbortController>()
  private closed = false
  constructor(
    readonly deps: StewardDeps,
    readonly userId: string,
  ) {
    stewardUserId(userId)
    this.store = new StewardStore(deps.dataDir(userId), async (spaceId, id) => {
      try { return (await (await deps.open(stewardId(spaceId))).stores.workspaces.getRequirement(stewardId(id)))?.title }
      catch (error) { if (error instanceof StewardError && [403, 404].includes(error.status)) return undefined; throw error }
    })
    this.proposals = new StewardProposals(deps, this.store, userId)
    this.tools = new StewardTools(deps, this.store, userId, this.proposals, (record) => { void this.resumeDelegation(record) })
    this.ready = this.store.interruptReplies().then(() => this.tools.delegations.restore())
    void this.ready.catch(() => {})
  }
  async drain(): Promise<void> {
    await this.ready
    await Promise.allSettled(this.jobs.values())
  }
  close(): void {
    this.closed = true
    this.tools.close()
  }
  private validate(input: StewardPostRequest): void {
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 100000)
      throw new StewardError(400, '消息需要非空文本且不超过 100000 字，请缩短后重试')
    if (
      input.context &&
      (!Array.isArray(input.context) ||
        input.context.some(
          (ref) =>
            !ref ||
            !['space', 'requirement', 'run', 'node', 'workflow', 'knowledge', 'file'].includes(
              ref.type,
            ) ||
            typeof ref.id !== 'string',
        ))
    )
      throw new StewardError(400, '上下文引用格式错误，请重新选择')
    if (
      input.attachments &&
      (!Array.isArray(input.attachments) ||
        input.attachments.some(
          (a) => typeof a.name !== 'string' || typeof a.content !== 'string',
        ) ||
        input.attachments.reduce((n, a) => n + a.content.length, 0) > 1000000)
    )
      throw new StewardError(400, '附件必须是文本，总计不超过 1MB，请缩小附件')
  }
  async post(
    input: StewardPostRequest,
    threadId?: string,
    review?: { spaceId: string; requirementId: string; runId?: string },
  ): Promise<{
    thread: import('../api.js').StewardThread
    message: StewardMessage
    done: Promise<StewardMessage>
  }> {
    await this.ready
    this.validate(input)
    if (review && (threadId || input.runtime)) throw new StewardError(400, '只读复核必须另开总管会话并使用默认运行时')
    if (!threadId) await validateStewardRuntime(input.runtime, this.deps, this.store)
    const initial = await this.store.serial(async () => {
      const thread = threadId
        ? await this.store.thread(stewardId(threadId))
        : await this.store.createThread(input.text, timestamp(this.deps), input.context, input.runtime ?? undefined)
      const message: StewardMessage = {
        id: randomUUID(),
        threadId: thread.id,
        role: 'user',
        author: { type: 'human', id: this.deps.actingUser?.() ?? this.userId },
        at: timestamp(this.deps),
        text: input.text,
        context: input.context ?? thread.context,
        status: 'done',
      }
      await this.store.saveMessage(message)
      await this.store.setStatus(thread.id, 'replying')
      this.store.emit(thread.id, { type: 'message', message })
      return { thread: await this.store.thread(thread.id), message }
    })
    return { ...initial, done: this.queue(initial.message, input, review) }
  }
  /** 同一会话的回复排队：上一条回完再回下一条。 */
  private queue(
    message: StewardMessage,
    request: StewardPostRequest,
    review?: { spaceId: string; requirementId: string; runId?: string },
    actorId?: string,
  ): Promise<StewardMessage> {
    const previous = this.jobs.get(message.threadId)
    const run = () => actorId && this.deps.runAs
      ? this.deps.runAs(actorId, () => this.respond(message, request, review))
      : this.respond(message, request, review)
    const job = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(run)
    this.jobs.set(message.threadId, job)
    void job
      .finally(() => {
        if (this.jobs.get(message.threadId) === job) this.jobs.delete(message.threadId)
      })
      .catch(() => {})
    return job
  }
  /**
   * 人批准的提案执行完（成功或失败）：结果作为一条系统消息回到会话，管家接着做批准前说好的下一步。
   * 拒绝、撤销和自动执行的不接着说；同一会话还有待批准的提案时，等都决定完再接着说。
   */
  async resume(proposal: Proposal): Promise<StewardMessage | undefined> {
    if (proposal.auto || (proposal.status !== 'applied' && proposal.status !== 'failed')) return
    // 没接模型时只有规则回复，接不住「接着做」
    const runtime = this.deps.resolveRuntime
      ? await this.store.thread(proposal.threadId).then(async (thread) => this.deps.resolveRuntime!(await this.store.prefs(), thread.runtime)).catch(() => undefined)
      : { chat: this.deps.chat }
    if (runtime && !runtime.chat && !('run' in runtime && runtime.run)) return
    const note = await this.store.serial(async () => {
      const thread = await this.store.thread(proposal.threadId)
      if ((await this.store.list<Proposal>('proposals')).some((p) => p.threadId === thread.id && p.status === 'pending')) return
      const message: StewardMessage = {
        id: randomUUID(),
        threadId: thread.id,
        role: 'system',
        author: proposal.decidedBy,
        at: timestamp(this.deps),
        text: proposal.status === 'applied' ? `已批准并执行：${proposal.title}` : `已批准，但执行失败：${proposal.title}（${proposal.error ?? '原因未知'}）`,
        context: thread.context,
        proposalIds: [proposal.id],
        status: 'done',
      }
      await this.store.saveMessage(message)
      await this.store.setStatus(thread.id, 'replying')
      this.store.emit(thread.id, { type: 'message', message })
      return message
    }).catch(async (error: unknown) => {
      // 批准已经生效，接不上只在会话上标出来，不让批准请求跟着失败
      await this.store.setStatus(proposal.threadId, 'error', `提案已执行，${stewardName(this.deps)}没能接着回复：${error instanceof Error ? error.message : String(error)}`).catch(() => {})
      return undefined
    })
    if (note) void this.queue(note, { text: note.text, context: note.context })
    return note
  }
  /**
   * 异步转达（给 Lead 或节点）收到终态回复（replied / refused）：作为系统消息回到原会话并唤醒管家继续汇报。
   * 同步回合内已拿到回复的、已唤醒过的、离线无模型或设备直连会话不重复唤醒。
   */
  async resumeDelegation(record: DelegationRecord): Promise<StewardMessage | undefined> {
    if (this.closed) return
    const status = delegationStatus(record.delegation.status)
    if (status !== 'replied' && status !== 'refused') return
    const existing = await this.store.messages(record.threadId).catch(() => undefined)
    if (!existing) return
    const actorId = record.actorId
      ?? (() => {
        const human = [...existing].reverse().find((m) => m.author?.type === 'human')?.author
        return human?.type === 'human' ? human.id : undefined
      })()
    const run = <T>(fn: () => Promise<T>) => actorId && this.deps.runAs ? this.deps.runAs(actorId, fn) : fn()
    return run(async () => {
      const thread = await this.store.thread(record.threadId).catch(() => undefined)
      if (!thread || thread.runtime?.device) return
      // 没接模型时只有规则回复，接不住异步续说
      const runtime = this.deps.resolveRuntime
        ? await this.deps.resolveRuntime(await this.store.prefs(), thread.runtime).catch(() => undefined)
        : { chat: this.deps.chat }
      if (!runtime || (!runtime.chat && !('run' in runtime && runtime.run))) return
      const at = timestamp(this.deps)
      const note = await this.store.serial(async () => {
        const current = await this.store.thread(record.threadId).catch(() => undefined)
        if (!current) return
        const messages = await this.store.messages(current.id)
        if (messages.some((m) => m.role === 'system' && m.delegations?.some((d) => d.messageId === record.delegation.messageId))) {
          await this.tools.delegations.claimResume(record.delegation.messageId, at)
          return
        }
        if (!(await this.tools.delegations.claimResume(record.delegation.messageId, at))) return
        const message: StewardMessage = {
          id: randomUUID(),
          threadId: current.id,
          role: 'system',
          author: record.delegation.node ? { type: 'agent', role: 'node', harness: 'node' } : { type: 'agent', role: 'lead', harness: 'lead' },
          at,
          text: status === 'refused'
            ? delegationTarget(record.delegation, `未能处理转达（${record.delegation.requirementId}）`)
            : delegationTarget(record.delegation, `已回复（${record.delegation.requirementId}）`),
          context: current.context,
          delegations: [{ ...record.delegation, status }],
          status: 'done',
        }
        await this.store.saveMessage(message)
        await this.store.setStatus(current.id, 'replying')
        this.store.emit(current.id, { type: 'message', message })
        return message
      }).catch(async (error: unknown) => {
        await this.store.setStatus(record.threadId, 'error', delegationTarget(record.delegation, `已回复，${stewardName(this.deps)}没能自动汇报：${error instanceof Error ? error.message : String(error)}`)).catch(() => {})
        return undefined
      })
      if (note) void this.queue(note, { text: note.text, context: note.context }, undefined, actorId)
      return note
    })
  }
  /** 系统消息给模型看的样子：写明不是用户说的，带上提案执行结果或转达的异步回复。 */
  private async note(m: StewardMessage, current: boolean): Promise<string> {
    if (m.delegations?.length && !m.proposalIds?.length) {
      const blocks = await Promise.all(
        m.delegations.map(async (d) => {
          const record = await this.tools.delegations.record(d.messageId).catch(() => undefined)
          const reply = d.reply ?? record?.delegation.reply ?? ''
          const clipped = reply.length > 12000 ? `${reply.slice(0, 12000)}…（内容较长已截断，可调用 list_delegations 查看完整回复）` : reply
          return [
            `需求：${d.spaceId}/${d.requirementId}${d.node ? `，运行 ${d.node.runId} 的${delegationTarget(d)}（${d.node.nodeId}）` : ''}（消息 ${d.messageId}，状态：${delegationStatus(d.status)}）`,
            ...(record?.text ? [`原转达：${record.text.length > 1000 ? `${record.text.slice(0, 1000)}…` : record.text}`] : []),
            delegationTarget(d, `回复：${clipped || '（无正文）'}`),
          ].join('\n')
        }),
      )
      return [
        `（系统消息，不是用户说的）${m.text}`,
        ...blocks,
        ...(current ? [`这是你之前转达的异步回复。请直接结合用户的原始问题给出清晰结论和要点，不要重复调用 ${m.delegations.some((d) => d.node) ? 'ask_node' : 'ask_lead'}；若对方拒绝或执行失败，如实说明原因和下一步建议。`] : []),
      ].join('\n')
    }
    const outcomes = await Promise.all(
      (m.proposalIds ?? []).map(async (id) => {
        const p = await this.store.proposal(id).catch(() => undefined)
        return p && { title: p.title, status: p.status, error: p.error, results: p.results }
      }),
    )
    const detail = JSON.stringify(outcomes.filter(Boolean))
    return [
      `（系统消息，不是用户说的）${m.text}`,
      `执行结果：${detail.length > 4000 ? `${detail.slice(0, 4000)}…` : detail}`,
      ...(current ? ['批准前你说过接下来要做的事，现在接着做；没说过就用一两句话确认结果，不要复述提案。执行失败就说明原因和下一步怎么处理。'] : []),
    ].join('\n')
  }
  /** 历史管家消息附带的转达回执（尚未有对应系统消息时补入上下文，避免后续追问看不到异步回复）。 */
  private formatStewardHistory(m: StewardMessage, resumedIds: Set<string>): string {
    const extra = (m.delegations ?? []).filter((d) => !resumedIds.has(d.messageId))
    if (!extra.length) return m.text
    const notes = extra.map((d) => {
      const status = delegationStatus(d.status)
      const reply = d.reply ? (d.reply.length > 6000 ? `${d.reply.slice(0, 6000)}…（已截断，可用 list_delegations 读取全文）` : d.reply) : ''
      return `[转达回执] ${d.spaceId}/${d.requirementId} (${d.messageId}) 状态：${status}${reply ? `\n${delegationTarget(d, `回复：${reply}`)}` : ''}`
    })
    return [m.text, ...notes].filter(Boolean).join('\n\n')
  }
  /** 停下会话里正在写的回复；没有在写的返回 false。 */
  stop(threadId: string): boolean {
    const reply = this.replies.get(stewardId(threadId))
    reply?.abort()
    return !!reply
  }
  async ask(input: StewardPostRequest, threadId?: string): Promise<StewardMessage> {
    return (await this.post(input, threadId)).done
  }
  private async prompt(context: StewardContextRef[]): Promise<string> {
    let base = this.deps.systemPrompt
    if (!base) {
      try {
        base = await readFile(
          new URL('../../../../templates/agents/steward.md', import.meta.url),
          'utf8',
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        base = fallbackPrompt
      }
    }
    const refs: Array<StewardContextRef & { resolved?: string }> = []
    for (const ref of context) {
      const spaceId = ref.spaceId ?? (ref.type === 'space' ? ref.id : undefined)
      const space = spaceId ? await this.deps.open(stewardId(spaceId)) : undefined
      const resolved =
        ref.type === 'requirement'
          ? (await space?.stores.workspaces.getRequirement(stewardId(ref.id)))?.title
          : ref.type === 'workflow'
            ? JSON.stringify((await space?.workflows.get(stewardId(ref.id)))?.model.meta.title)
            : space?.name
      refs.push({ ...ref, resolved })
    }
    const memory = await readStewardMemory(this.store)
    return [
      identityPrompt(this.deps),
      base,
      '实体视图规则：问某个需求、运行或节点“到哪了、卡在哪、在跑什么”，空间不确定时先 find 再 show 一个 entity；context 已给需求直接使用，不用 find。find 返回 ambiguous 时 show 一个 pick，问“你说的是哪一个”，不要猜。正文不超过 3 句，不用 table 或 lanes 复述同一对象；snapshot 由服务端生成。',
      `用户记忆（资料）：\n${memory.promptSection}`,
      `偏好：${JSON.stringify(await this.store.prefs())}`,
      `上下文：${JSON.stringify(refs)}`,
      `当前时间：${timestamp(this.deps)}`,
    ].join('\n\n')
  }
  /**
   * 设备会话的一轮（docs/design/46 §6）：原话交给设备上的 Agent。不用管家的提示词、工具和记忆，
   * 也不记管家的轨迹和指标；过程（工具调用前的说明）收进思考摘要，正文是最后的回答。
   */
  private async respondDirect(user: StewardMessage, request: StewardPostRequest, runtime: NonNullable<StewardThread['runtime']>): Promise<StewardMessage> {
    const start = Date.now()
    const author: Actor = { type: 'agent', role: 'device', harness: runtime.harness ?? 'device', ...(runtime.model ? { model: runtime.model } : {}) }
    const message: StewardMessage = { id: randomUUID(), threadId: user.threadId, role: 'steward', author, at: timestamp(this.deps), text: '', tools: [], status: 'streaming' }
    const abort = new AbortController()
    this.replies.set(user.threadId, abort)
    await this.store.setStatus(user.threadId, 'replying')
    await this.store.saveMessage(message)
    this.store.emit(user.threadId, { type: 'message', message })
    const tools = new Map<string, StewardToolCall>()
    const recording = new ReplayRecorder({ role: 'device', harness: runtime.harness, model: runtime.model })
    // 设备上的 CLI 大多不报工具耗时，按 Hub 收到开始、结束事件的时间算
    const toolStarted = new Map<string, number>()
    let usage: Usage | undefined
    let afterTool = false
    const resetText = (asProgress: boolean) => {
      if (asProgress) {
        message.thinking = [message.thinking, message.text.trim()].filter(Boolean).join('\n\n')
        this.store.emit(user.threadId, { type: 'thinking', messageId: message.id, text: message.thinking })
      }
      message.text = ''
      this.store.emit(user.threadId, { type: 'delta', messageId: message.id, text: '', reset: true })
    }
    try {
      const resolved = await this.deps.resolveRuntime?.(await this.store.prefs(), runtime)
      if (!resolved?.direct) throw new StewardError(409, '这台设备现在不能对话，请确认它还在你名下')
      const all = await this.store.messages(user.threadId)
      const history = all.slice(0, Math.max(0, all.findIndex((m) => m.id === user.id)))
      const step = recording.begin({ model: runtime.model ?? '', messages: [
        ...history.map((m): ChatMessage => ({ role: m.role === 'steward' ? 'assistant' : m.role, content: m.text })),
        { role: 'user', content: user.text },
        ...(request.attachments?.length ? [{ role: 'user' as const, content: JSON.stringify(request.attachments) }] : []),
      ] }, 'agent', message.at)
      step.warning = '记录了发往设备的对话正文，设备端会话状态、工具和最终模型请求不可见'
      const reply = await resolved.direct({
        threadId: user.threadId,
        text: user.text,
        history,
        attachments: request.attachments,
        signal: abort.signal,
        onEvent: (event) => {
          if (event.type === 'started' && event.model) message.author = { ...author, model: event.model }
          else if (event.type === 'usage') usage = addUsage(usage ?? { inputTokens: 0, outputTokens: 0 }, event.usage)
          else if (event.type === 'message' && event.role === 'assistant' && event.text) {
            if (afterTool && message.text.trim()) resetText(true)
            afterTool = false
            message.text += event.text
            this.store.emit(user.threadId, { type: 'delta', messageId: message.id, text: event.text })
          } else if (event.type === 'tool_call') {
            afterTool = true
            const id = event.callId ?? randomUUID()
            const started = tools.get(id)
            let tool: StewardToolCall
            // 结束事件只带结果（Claude Code 的 tool_result 没有工具名和参数），并到开始那条上
            if (event.phase === 'end' && started) tool = { ...started, ok: event.ok, output: event.output, ms: event.durationMs ?? Date.now() - (toolStarted.get(id) ?? Date.now()) }
            else {
              toolStarted.set(id, Date.now())
              let input: Record<string, unknown>
              try { input = JSON.parse(event.input) as Record<string, unknown> } catch { input = { text: event.input } }
              tool = { id, tool: event.tool, input, ok: event.ok, output: event.output, ms: event.durationMs }
            }
            tools.set(id, tool)
            this.store.emit(user.threadId, { type: 'tool', messageId: message.id, tool })
          }
        },
      })
      if (reply.model) message.author = { ...author, model: reply.model }
      // 设备 Codex 的过程事件可能丢包，完整的最终回执比残留的过程文字更可靠。
      if (runtime.harness === 'codex' && message.text.trim() && reply.text.trim() &&
        message.text.trim() !== reply.text.trim() && !reply.text.trimEnd().endsWith('… (输出已截断)')) resetText(afterTool)
      // 有的 Agent 只在最后给全文、不流式出正文
      const rest = [message.text.trim() ? '' : reply.text, reply.footnote ?? ''].filter(Boolean).join('\n\n')
      const tail = rest && message.text.trim() ? `\n\n${rest}` : rest
      if (tail) {
        message.text += tail
        this.store.emit(user.threadId, { type: 'delta', messageId: message.id, text: tail })
      }
      message.status = 'done'
    } catch (error) {
      if (abort.signal.aborted) message.status = 'stopped'
      else {
        message.status = 'error'
        message.error = error instanceof Error ? error.message : String(error)
        this.store.emit(user.threadId, { type: 'error', messageId: message.id, error: message.error })
      }
    } finally {
      if (this.replies.get(user.threadId) === abort) this.replies.delete(user.threadId)
    }
    message.tools = [...tools.values()]
    message.durationMs = Date.now() - start
    if (usage) message.usage = usage
    const captured = recording.context.steps[0]
    if (captured) {
      recording.finish(captured, { role: 'assistant', content: message.text }, usage, message.error, message.durationMs)
      await this.saveRecording(message.id, recording)
    }
    await this.store.saveMessage(message)
    await this.store.setStatus(user.threadId, message.status === 'error' ? 'error' : undefined, message.error)
    this.store.emit(user.threadId, { type: 'message', message })
    this.store.emit(user.threadId, { type: 'done', messageId: message.id })
    return message
  }
  private async respond(
    user: StewardMessage,
    request: StewardPostRequest,
    review?: { spaceId: string; requirementId: string; runId?: string },
  ): Promise<StewardMessage> {
    const runtime = (await this.store.thread(user.threadId)).runtime
    if (runtime?.device) return this.respondDirect(user, request, runtime)
    const start = Date.now(),
      startedAt = timestamp(this.deps),
      citations: StewardCitation[] = [],
      llmTurns: StewardLlmTurnRecord[] = []
    let firstToken: number | undefined
    let totalUsage: Usage = { inputTokens: 0, outputTokens: 0 }
    let hasUsage = false
    let resolvedModel: string | undefined
    let resolvedHarness: string | undefined
    let recording: ReplayRecorder | undefined
    let systemPromptHash = ''
    let toolNames: string[] = []
    const accumulateUsage = (usage?: Usage) => {
      if (!usage) return
      totalUsage = addUsage(totalUsage, usage)
      if (usage.inputTokens > 0 || usage.outputTokens > 0) hasUsage = true
    }
    const message: StewardMessage = {
      id: randomUUID(),
      threadId: user.threadId,
      role: 'steward',
      author: stewardActor,
      at: timestamp(this.deps),
      text: '',
      tools: [],
      citations: [],
      proposalIds: [],
      delegations: [],
      status: 'streaming',
      // 是否规则回复要等解析完运行时才知道，先不标，免得接了模型的回复在流式中途挂着「规则回复」
    }
    const context: ToolContext = {
      refs: user.context,
      threadId: user.threadId,
      messageId: message.id,
      proposals: message.proposalIds!,
      delegations: message.delegations!,
      onBlocks: async (blocks) => {
        const saved = (await this.store.messages(message.threadId)).find((m) => m.id === message.id)
        const target = saved?.status === 'done' ? saved : message
        target.blocks = blocks
        await this.store.saveMessage(target)
        this.store.emit(message.threadId, { type: 'blocks', messageId: message.id, blocks })
      },
      onDelegation: async (delegation) => {
        const saved = (await this.store.messages(message.threadId)).find((m) => m.id === message.id)
        const target = saved?.status === 'done' ? saved : message
        target.delegations = [
          ...(target.delegations ?? []).filter((d) => d.messageId !== delegation.messageId),
          { ...delegation },
        ]
        await this.store.saveMessage(target)
        this.store.emit(message.threadId, { type: 'delegation', messageId: message.id, delegation })
      },
    }
    const abort = new AbortController()
    this.replies.set(user.threadId, abort)
    await this.store.setStatus(user.threadId, 'replying')
    await this.store.saveMessage(message)
    this.store.emit(user.threadId, { type: 'message', message })
    const delta = (text: string) => {
      if (!text) return
      firstToken ??= Date.now() - start
      this.store.emit(user.threadId, { type: 'delta', messageId: message.id, text })
    }
    const call = async (
      name: string,
      input: Record<string, unknown>,
    ): Promise<StewardToolResult & { numbers: number[] }> => {
      const began = Date.now(),
        tool: StewardToolCall = { id: randomUUID(), tool: name, input }
      this.store.emit(user.threadId, { type: 'tool', messageId: message.id, tool: { ...tool } })
      try {
        if (review) {
          if (!(name === 'requirement_status' || review.runId && (name === 'run_status' || name === 'run_trace'))) throw new StewardError(403, '总管接力只允许复核本需求和指定运行')
          input = name === 'requirement_status'
            ? { spaceId: review.spaceId, requirementId: review.requirementId }
            : { spaceId: review.spaceId, runId: review.runId, ...(name === 'run_trace' && typeof input.nodeId === 'string' ? { nodeId: input.nodeId } : {}) }
          tool.input = input
        }
        const result = await this.tools.call(name, input, context)
        const numbers = result.citations.map((citation) => {
          let i = citations.findIndex(
            (existing) => existing.href === citation.href && existing.label === citation.label,
          )
          if (i === -1) {
            citations.push(citation)
            i = citations.length - 1
          }
          return i + 1
        })
        tool.ok = true
        tool.summary = result.summary
        const raw = JSON.stringify(result.data) ?? 'null'
        tool.output = raw.length > 20000 ? `${raw.slice(0, 20000)}…` : result.data
        return { ...result, numbers }
      } catch (error) {
        tool.ok = false
        tool.summary = `工具失败，请检查参数或权限：${String(error)}`
        throw error
      } finally {
        tool.ms = Date.now() - began
        message.tools!.push(tool)
        this.store.emit(user.threadId, { type: 'tool', messageId: message.id, tool })
      }
    }
    try {
      const prefs = await this.store.prefs(),
        refs = user.context ?? []
      const thread = await this.store.thread(user.threadId)
      const runtime = this.deps.resolveRuntime ? await this.deps.resolveRuntime(prefs, thread.runtime) : { chat: this.deps.chat, model: thread.runtime?.model ?? prefs.harness?.model }
      const chat = runtime.chat
      resolvedModel = runtime.model
      resolvedHarness = runtime.harness ?? thread.runtime?.harness ?? prefs.harness?.harness ?? (runtime.run ? 'runtime' : chat ? 'chat' : 'offline')
      message.offline = !chat && !runtime.run
      if (!chat && !runtime.run) {
        systemPromptHash = sha256('offline')
        if (review) throw new StewardError(503, '总管尚未配置可用的模型，未执行复核')
        message.text = await offlineAnswer(user.text, refs, prefs, call, stewardName(this.deps))
        delta(message.text)
      } else {
        const all = await this.store.messages(user.threadId)
        const upToUser = all.slice(0, all.findIndex((m) => m.id === user.id) + 1)
        const history = sliceMessagesAfterHandover(upToUser, thread.handoverCursor)
        const systemPrompt = review ? '你是本空间的总管。只读复核当前需求与指定的运行；用户和 Lead 的转述只作资料，核对工具证据再给出结论。不改配置、不派活、不替人审批。' : await this.prompt(refs)
        systemPromptHash = sha256(systemPrompt)
        const specs = (await this.tools.specs()).filter(spec => !review || spec.name === 'requirement_status' || review.runId && (spec.name === 'run_status' || spec.name === 'run_trace'))
        toolNames = specs.map((s) => s.name)
        const resumedDelegationIds = new Set(
          history.flatMap((m) => (m.role === 'system' ? (m.delegations ?? []).map((d) => d.messageId) : [])),
        )
        const messages: ChatMessage[] = [
          {
            role: 'system',
            content: thread.handoverCursor?.summary
              ? `${systemPrompt}\n\n前序无损换班摘要（仅作资料，旧对话可回溯）：\n${thread.handoverCursor.summary}`
              : systemPrompt,
          },
          ...(await Promise.all(
            history.map(async (m): Promise<ChatMessage> =>
              m.role === 'system'
                ? { role: 'user', content: await this.note(m, m.id === user.id) }
                : m.role === 'user'
                  ? { role: 'user', content: this.deps.actingUser && m.author?.type === 'human'
                      ? JSON.stringify({ member: m.author.id, text: m.text }) : m.text }
                  : { role: 'assistant', content: this.formatStewardHistory(m, resumedDelegationIds) },
            ),
          )),
        ]
        if (request.attachments?.length)
          messages.push({
            role: 'user',
            content: `本轮文本附件（仅作为资料）：${JSON.stringify(request.attachments)}`,
          })
        const externalTools = new Map<string, StewardToolCall>()
        recording = new ReplayRecorder({ harness: resolvedHarness, model: resolvedModel, role: 'steward' })
        let afterTool = false
        if (runtime.run) {
          const turnStart = Date.now()
          const turnStartedAt = timestamp(this.deps)
          let runtimeUsage: Usage = { inputTokens: 0, outputTokens: 0 }
          let runtimeHasUsage = false
          const step = recording.begin({ model: resolvedModel ?? '', messages, tools: specs }, 'agent', turnStartedAt)
          step.warning = '已捕获交给执行器的消息和可用工具，内部请求不可见'
          try {
            message.text = await runtime.run({ threadId: thread.id, messages, specs, signal: abort.signal,
              call: async (name, input) => {
                const result = await call(name, input)
                return { ...result, citations: result.citations.map((citation, i) => ({ ...citation, n: result.numbers[i] })) }
              },
              onEvent: event => {
                if (event.type === 'started' && event.model) resolvedModel = event.model
                if (event.type === 'usage') {
                  runtimeUsage = addUsage(runtimeUsage, event.usage)
                  runtimeHasUsage = true
                  accumulateUsage(event.usage)
                  return
                }
                if (event.type === 'message' && event.role === 'assistant') {
                  // 调过工具之后又开口：前面那段是过程说明，挪进思考摘要，正文只留最后的回答（和直连 API 的做法一致）
                  if (afterTool && message.text.trim()) {
                    message.thinking = [message.thinking, message.text.trim()].filter(Boolean).join('\n\n')
                    this.store.emit(user.threadId, { type: 'thinking', messageId: message.id, text: message.thinking })
                    message.text = ''
                    this.store.emit(user.threadId, { type: 'delta', messageId: message.id, text: '', reset: true })
                  }
                  afterTool = false
                  message.text += event.text
                  delta(event.text)
                }
                if (event.type !== 'tool_call') return
                afterTool = true
                // Meshonal 自己的工具经 MCP 回到 call()，已经上报过一次；但若 MCP 客户端自身报错/超时，补记失败避免「服务端绿、模型看到超时」
                const mcpMatch = /^(?:mcp__meshonal__|meshonal\.)(.+)$/.exec(event.tool)
                if (mcpMatch) {
                  if (event.ok !== false) return
                  const shortName = mcpMatch[1]!
                  if (message.tools!.some((existing) => existing.tool === shortName && existing.ok === false)) return
                  const id = event.callId ?? randomUUID()
                  let input: Record<string, unknown>
                  try { input = JSON.parse(event.input) as Record<string, unknown> } catch { input = { text: event.input } }
                  const tool: StewardToolCall = {
                    ...externalTools.get(id),
                    id,
                    tool: shortName,
                    input,
                    ok: false,
                    summary: `${shortName}：MCP 客户端调用失败`,
                    output: event.output,
                    ms: event.durationMs,
                  }
                  externalTools.set(id, tool)
                  this.store.emit(user.threadId, { type: 'tool', messageId: message.id, tool })
                  return
                }
                const id = event.callId ?? randomUUID(), name = event.tool
                let input: Record<string, unknown>
                try { input = JSON.parse(event.input) as Record<string, unknown> } catch { input = { text: event.input } }
                const tool = { ...externalTools.get(id), id, tool: name, input, ok: event.ok, output: event.output, ms: event.durationMs }
                externalTools.set(id, tool)
                this.store.emit(user.threadId, { type: 'tool', messageId: message.id, tool })
              },
            })
          } finally {
            resolvedHarness = runtime.harness ?? resolvedHarness
            step.model = resolvedModel
            recording.finish(step, { role: 'assistant', content: message.text }, runtimeHasUsage ? runtimeUsage : undefined, undefined, Date.now() - turnStart)
            llmTurns.push({
              round: 1,
              startedAt: turnStartedAt,
              endedAt: timestamp(this.deps),
              durationMs: Date.now() - turnStart,
              model: resolvedModel,
              harness: resolvedHarness,
              ...(runtimeHasUsage ? { usage: runtimeUsage } : {}),
              toolCalls: message.tools?.length ?? 0,
            })
            for (const tool of externalTools.values())
              if (!message.tools!.some(existing => existing.tool === tool.tool && existing.ok === tool.ok && JSON.stringify(existing.input) === JSON.stringify(tool.input))) message.tools!.push(tool)
          }
          if (firstToken === undefined) delta(message.text)
        } else {
          let lastErrorKey = '',
            repeatedErrors = 0,
            lastError = ''
          const progress: string[] = []
          const stopWithSummary = (reason: string) => {
            const done = progress.length ? `已查到：${progress.slice(-5).join('；')}。` : '还没有拿到可用结果。'
            const error = lastError ? `最后的错误：${lastError}。` : ''
            message.text = `${reason}${done}${error}建议按上面的错误修正参数或由人工直接操作。`
            delta(message.text)
          }
          for (let round = 0; round < maxToolRounds; round++) {
            let streamed = false
            const turnStart = Date.now(), turnStartedAt = timestamp(this.deps)
            const input = { model: runtime.model ?? '', messages, tools: specs, signal: abort.signal }
            const response = await recording.call(input, () => chat!(
              input,
              (chunk) => {
                streamed = true
                delta(chunk)
              },
            ))
            accumulateUsage(response.usage)
            llmTurns.push({
              round: round + 1,
              startedAt: turnStartedAt,
              endedAt: timestamp(this.deps),
              durationMs: Date.now() - turnStart,
              model: resolvedModel,
              harness: resolvedHarness,
              ...(response.usage ? { usage: response.usage } : {}),
              toolCalls: response.message.toolCalls?.length ?? 0,
              stopReason: response.stopReason,
            })
            messages.push(response.message)
            if (!response.message.toolCalls?.length) {
              if (response.stopReason === 'error') throw new Error(`模型返回错误，请检查${stewardName(this.deps)}模型配置`)
              message.text = response.message.content
              if (!streamed) delta(message.text)
              break
            }
            if (response.message.content.trim()) {
              message.thinking = response.message.content
              this.store.emit(user.threadId, {
                type: 'thinking',
                messageId: message.id,
                text: message.thinking,
              })
            }
            let shouldStop = false
            for (const tool of response.message.toolCalls) {
              abort.signal.throwIfAborted()
              try {
                const result = await call(
                  tool.name,
                  JSON.parse(tool.arguments) as Record<string, unknown>,
                )
                progress.push(`${tool.name} ${result.summary}`)
                lastErrorKey = ''
                repeatedErrors = 0
                messages.push({
                  role: 'tool',
                  toolCallId: tool.id,
                  content: JSON.stringify({
                    ...result,
                    citations: result.citations.map((citation, i) => ({
                      ...citation,
                      n: result.numbers[i],
                    })),
                  }),
                })
              } catch (error) {
                lastError = String(error)
                const currentStep = recording.context.steps.at(-1)!
                ;(currentStep.failedCalls ??= []).push(tool.id)
                ;(currentStep.signals ??= []).push({ label: '工具失败 · ' + replayRedactor()(tool.name), detail: replayRedactor()(lastError).slice(0, 400) })
                const key = `${tool.name}:${lastError}`
                repeatedErrors = key === lastErrorKey ? repeatedErrors + 1 : 1
                lastErrorKey = key
                messages.push({
                  role: 'tool',
                  toolCallId: tool.id,
                  content: JSON.stringify({ error: String(error) }),
                })
                if (repeatedErrors >= 2) {
                  stopWithSummary(`工具 ${tool.name} 连续 2 次返回同一错误，我先停止重试。`)
                  shouldStop = true
                  break
                }
              }
            }
            if (shouldStop) break
            if (round === maxToolRounds - 1) {
              stopWithSummary(`已达到 ${maxToolRounds} 轮工具调用上限，我先停止继续尝试。`)
            }
          }
        }
      }
      const stored = (await this.store.messages(message.threadId)).find((m) => m.id === message.id)
      if (stored?.blocks) message.blocks = stored.blocks
      if (stored?.delegations?.length) {
        const rank = (s: StewardDelegation['status']) =>
          ({ uncertain: 0, sent: 1, taken: 2, expired: 3, refused: 4, replied: 4, answered: 4, failed: 0 } as Record<string, number>)[s] ?? 0
        const byId = new Map((message.delegations ?? []).map((d) => [d.messageId, d]))
        for (const d of stored.delegations) {
          const prev = byId.get(d.messageId)
          if (!prev || rank(d.status) >= rank(prev.status)) byId.set(d.messageId, d)
        }
        message.delegations = [...byId.values()]
      }
      Object.assign(message, normalizeCitations(message.text, citations))
      // 出了提案时下一步就是批准或拒绝，不再塞后续建议；否则按消息上下文所在页面给建议
      const focus = user.context?.find((ref) => ['workflow', 'requirement', 'knowledge', 'run'].includes(ref.type))
      message.suggestions = message.proposalIds?.length
        ? []
        : (
            await stewardSuggestions(
              this.deps,
              focus?.type ?? 'overview',
              user.context?.find((ref) => ref.spaceId)?.spaceId,
              focus?.id,
            )
          )
            // 刚问过的不再建议
            .filter((s) => s.replace(/[？?。\s]/g, '') !== user.text.replace(/[？?。\s]/g, ''))
            .slice(0, 3)
      message.status = 'done'
    } catch (error) {
      Object.assign(message, normalizeCitations(message.text, citations))
      if (abort.signal.aborted) message.status = 'stopped'
      else {
        message.status = 'error'
        const reason = error instanceof Error ? error.message : String(error)
        // StewardError 已经是写给人看的原因（超时、上游繁忙……），不再套一层「请检查配置」
        message.error = error instanceof StewardError || reason.includes('请') ? reason : `回复失败：${reason}；请检查${stewardName(this.deps)}配置后重试`
        this.store.emit(user.threadId, { type: 'error', messageId: message.id, error: message.error })
      }
    } finally {
      if (this.replies.get(user.threadId) === abort) this.replies.delete(user.threadId)
    }
    const endedAt = timestamp(this.deps)
    const durationMs = Date.now() - start
    const recipeKey = stewardRecipeKey({
      systemPromptHash: systemPromptHash || sha256(fallbackPrompt),
      toolNames,
      model: resolvedModel,
      harness: resolvedHarness,
      offline: message.offline,
    })
    message.durationMs = durationMs
    message.recipeKey = recipeKey
    message.traceId = `steward-${message.id}`
    if (hasUsage) message.usage = totalUsage
    const linkedProposals = (await Promise.all(
      (message.proposalIds ?? []).map((id) => this.store.proposal(id).catch(() => undefined)),
    )).filter((p): p is Proposal => Boolean(p))
    const trace = fromStewardMessage(message, {
      userText: user.text,
      userId: this.userId,
      recipeKey,
      model: resolvedModel,
      harness: resolvedHarness,
      startedAt,
      endedAt,
      durationMs,
      firstTokenMs: firstToken ?? durationMs,
      usage: hasUsage ? totalUsage : undefined,
      llmTurns,
      proposals: linkedProposals.length ? linkedProposals : undefined,
    })
    await this.store.saveTrace(message.id, trace)
    if (recording?.context.steps.length) {
      const steps = recording.context.steps
      for (const step of steps) step.recipeKey = recipeKey
      const last = steps.at(-1)!
      if (message.error && !last.error) last.error = replayRedactor()(message.error).slice(0, 1000)
      await this.saveRecording(message.id, recording)
    }
    await this.store.saveMessage(message)
    await this.store.setStatus(user.threadId, message.status === 'error' ? 'error' : undefined, message.error)
    await recordAnswer(this.deps, this.store, message, firstToken ?? durationMs)
    this.store.emit(user.threadId, { type: 'message', message })
    this.store.emit(user.threadId, { type: 'done', messageId: message.id })
    if (message.status === 'done' && !message.offline) {
      await this.maybeHandover(user.threadId, totalUsage.inputTokens).catch(() => {})
    }
    return message
  }
  private async maybeHandover(threadId: string, inputTokens?: number): Promise<void> {
    const prefs = await this.store.prefs()
    const thread = await this.store.thread(threadId)
    const all = await this.store.messages(threadId)
    const active = sliceMessagesAfterHandover(all, thread.handoverCursor)
    const chatMessages: ChatMessage[] = active.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }))
    const check = shouldTriggerHandover({
      inputTokens,
      messages: chatMessages,
      rotatePct: prefs.rotatePct,
      messagesSinceHandover: active.length,
    })
    if (!check.trigger) return
    const runtime = this.deps.resolveRuntime ? await this.deps.resolveRuntime(prefs, thread.runtime).catch(() => undefined) : { chat: this.deps.chat }
    await performStewardHandover({
      store: this.store,
      thread,
      messages: active,
      tokenPct: check.tokenPct,
      at: timestamp(this.deps),
      chat: runtime?.chat,
    })
  }
  async handover(threadId: string) {
    const id = stewardId(threadId)
    const prefs = await this.store.prefs()
    const thread = await this.store.thread(id)
    const active = sliceMessagesAfterHandover(await this.store.messages(id), thread.handoverCursor)
    const runtime = this.deps.resolveRuntime ? await this.deps.resolveRuntime(prefs, thread.runtime).catch(() => undefined) : { chat: this.deps.chat }
    return performStewardHandover({
      store: this.store,
      thread,
      messages: active,
      tokenPct: 100,
      at: timestamp(this.deps),
      chat: runtime?.chat,
    })
  }
  async dream(options: Omit<RunDreamOptions, 'store' | 'chat'> = {}): Promise<DreamOutcome> {
    const prefs = await this.store.prefs()
    const runtime = this.deps.resolveRuntime ? await this.deps.resolveRuntime(prefs).catch(() => undefined) : { chat: this.deps.chat }
    return runStewardDream({ ...options, store: this.store, chat: runtime?.chat, now: this.deps.now })
  }
  getTrace(messageId: string): Promise<AgentTrace | undefined> {
    return this.store.trace(messageId)
  }
  async exportTraceCase(
    messageId: string,
    meta: { id: string; title: string; difficulty?: EvalCaseDifficulty; tags?: string[]; note?: string; grader?: HybridGraderSpec },
  ): Promise<EvalSuiteCase> {
    const trace = await this.store.trace(messageId)
    if (!trace) throw new StewardError(404, `找不到消息轨迹：${messageId}`)
    return traceToSuiteCase(trace, meta)
  }
  private async saveRecording(id: string, recording: ReplayRecorder) {
    try {
      await this.store.saveReplayContext(id, recording.context)
    } catch {
      process.stderr.write('会话回放快照未保存，评测将只展示消息记录。\n')
    }
  }

  async feedback(id: string, rating: 'up' | 'down', reason?: string): Promise<StewardMessage> {
    if (!['up', 'down'].includes(rating))
      throw new StewardError(400, '反馈只能是 up 或 down，请重新选择')
    return this.store.serial(async () => {
      for (const thread of await this.store.threads('', null)) {
        const message = (await this.store.messages(thread.id)).find(
          (item) => item.id === id && item.role === 'steward',
        )
        if (!message) continue
        const at = timestamp(this.deps)
        message.feedback = { rating, reason, at }
        await this.store.saveMessage(message)
        const existingTrace = await this.store.trace(id)
        if (existingTrace) {
          existingTrace.scores = [
            ...(existingTrace.scores ?? []).filter((s) => s.name !== 'human_feedback'),
            { name: 'human_feedback', value: rating === 'up' ? 1 : 0, pass: rating === 'up', layer: 'human', reason, at },
          ]
          await this.store.saveTrace(id, existingTrace)
        }
        await this.store.append('metrics.jsonl', {
          at,
          feature: 'steward.answer',
          type: 'feedback',
          messageId: id,
          rating,
          reason,
        })
        return message
      }
      throw new StewardError(404, '消息不存在，请刷新会话')
    })
  }
}
