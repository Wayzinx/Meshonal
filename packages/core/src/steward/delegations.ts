import { randomUUID } from 'node:crypto'
import type { StewardDelegation } from '../api.js'
import { DEFAULT_RECEIPT_TIMEOUT_MINUTES } from '../lead/receipts.js'
import type { DelegationStatus, RoomMessage } from '../types.js'
import { sha256 } from '../util/hash.js'
import { StewardError, stewardId, timestamp, type DelegationReceipt, type StewardDeps, type StewardNodeTarget, type StewardSpace } from './contracts.js'
import type { StewardStore } from './store.js'

/** 同步等对方回复的默认上限（远低于 Claude Code / Codex 默认 60s MCP 超时，避免客户端抢先掐断）。 */
const DEFAULT_WAIT_MS = 15_000
/** 收到"已接手"后的短暂宽限：快回复直接在本轮返回，长任务立刻返回，后续异步唤醒。 */
const TAKEN_GRACE_MS = 3_000
/** 单次同步等待的硬上限（避免与 60s MCP 客户端默认超时撞车）。 */
const MAX_WAIT_MS = 45_000
/** 对方接手后迟迟没有动静时，隔这么久主动查一次，防止订阅长期滞留。 */
const WATCHDOG_MS = 60 * 60_000
const EXPIRES_MS = DEFAULT_RECEIPT_TIMEOUT_MINUTES * 60_000

export interface DelegationRecord {
  delegation: StewardDelegation
  threadId: string
  text: string
  sentAt: string
  /** 发起转达的成员 ID：空间总管异步回填与自动续说时用于恢复操作者身份。 */
  actorId?: string
  /** 已同步消化或已触发异步续说的时间戳：防止重复唤醒。 */
  resumedAt?: string
}

export interface DelegationContext {
  threadId: string
  delegations: StewardDelegation[]
  onDelegation?: (delegation: StewardDelegation) => Promise<void>
}

export function delegationStatus(status: StewardDelegation['status']): DelegationStatus {
  return status === 'answered' ? 'replied' : status === 'failed' ? 'uncertain' : status
}

/** 转给了谁：节点的执行者，或需求的 Lead；tail 接在后面，Lead 是英文，中间留一个空格。 */
export const delegationTarget = (delegation: Pick<StewardDelegation, 'node'>, tail = '') => delegation.node ? `节点「${delegation.node.title}」${tail}` : ['Lead', tail].filter(Boolean).join(' ')

/** 工具卡上的一句话。 */
export function delegationSummary(delegation: StewardDelegation): string {
  switch (delegationStatus(delegation.status)) {
    case 'sent': return delegation.node ? `已发出，等${delegationTarget(delegation, '做完手头这一轮')}` : '已发出，等待 Lead 接手'
    case 'replied': return delegationTarget(delegation, '已回复')
    case 'refused': return delegationTarget(delegation, '未能处理')
    case 'expired': return '已过期，无人接手'
    case 'uncertain': return '发送结果不确定'
    default: return delegationTarget(delegation, '已接手，等待异步回复')
  }
}

const hasAnswer = (status: DelegationStatus) => status === 'replied' || status === 'refused'
const settled = (delegation: StewardDelegation) => ['replied', 'refused', 'expired'].includes(delegationStatus(delegation.status))

/** 群里的一条消息算不算这条转达的回执。 */
function leadReceipt(message: RoomMessage, messageId: string): DelegationReceipt | undefined {
  if (message.replyTo !== messageId || message.author.type !== 'agent' || message.author.role !== 'lead') return
  if (message.receipt?.status === 'taken') return { status: 'taken', at: message.at }
  if (message.receipt?.status === 'refused') return { status: 'refused', at: message.at, reply: message.text }
  if (message.receipt?.status === 'replied' || !message.receipt && message.kind === 'text') return { status: 'replied', at: message.at, reply: message.text }
  return
}

/** 把回执记到转达上；没有进展（重复的，或回复之后才到的"已接手"）返回 false。 */
function advance(delegation: StewardDelegation, receipt: DelegationReceipt): boolean {
  if (receipt.status === 'sent' || receipt.status === 'taken' && !['sent', 'uncertain', 'expired'].includes(delegation.status)) return false
  delegation.status = receipt.status
  delegation.at = receipt.at
  if (receipt.reply === undefined) delete delegation.reply
  else delegation.reply = receipt.reply
  return true
}

type ReadReceipt = (messageId: string) => DelegationReceipt | undefined | Promise<DelegationReceipt | undefined>

/** 一条转达怎么发、怎么收回执：Lead 走需求群聊，节点走它的会话。 */
interface Channel {
  send(): Promise<string>
  watch(notify: (read: ReadReceipt) => void): () => void
  /** 随时能查进度的渠道才有；Lead 的回执是群里的下一条消息，只能等。 */
  read?: ReadReceipt
}

/** 总管、管家把话转给别人并带回回执（docs/design/26 §4、46 §10）。 */
export class StewardDelegations {
  private readonly cleanups = new Set<() => void>()
  private readonly pendingSync = new Set<string>()
  constructor(
    private readonly deps: StewardDeps,
    private readonly store: StewardStore,
    private readonly userId: string,
    private readonly onSettled?: (record: DelegationRecord) => void | Promise<void>,
  ) {}

  close(): void {
    for (const cleanup of this.cleanups) cleanup()
    this.cleanups.clear()
    this.pendingSync.clear()
  }

  record(messageId: string): Promise<DelegationRecord | undefined> {
    return this.store.read<DelegationRecord>(this.file(messageId))
  }

  list(): Promise<DelegationRecord[]> {
    return this.store.list<DelegationRecord>('delegations')
  }

  /** 原子占位异步续说标记，确保同一条转达回执最多唤醒管家一次。 */
  claimResume(messageId: string, at: string): Promise<boolean> {
    return this.store.serial(async () => {
      const record = await this.record(messageId)
      if (!record || record.resumedAt) return false
      record.resumedAt = at
      await this.store.write(this.file(messageId), record)
      return true
    })
  }

  /** 服务重启后接着等还没有结论的转达。 */
  async restore(): Promise<void> {
    await this.refresh()
    for (const record of await this.list()) {
      if (settled(record.delegation)) continue
      const space = await this.runWithActor(record, () => this.space(record.delegation.spaceId))
      if (space) this.follow(record, space)
    }
  }

  async refresh(): Promise<StewardDelegation[]> {
    await this.adoptLegacy()
    const results: StewardDelegation[] = []
    const answered: DelegationRecord[] = []
    for (const record of await this.list()) {
      if (await this.check(record)) answered.push({ ...record, delegation: { ...record.delegation } })
      results.push({ ...record.delegation })
    }
    for (const record of answered) this.settle(record)
    return results
  }

  async resend(messageId: string, reason: string): Promise<StewardDelegation> {
    if (!reason.trim()) throw new StewardError(400, '重发必须填写原因，请补充后重试')
    await this.refresh()
    const record = await this.record(messageId)
    if (!record || !['uncertain', 'expired'].includes(delegationStatus(record.delegation.status))) throw new StewardError(409, '仅不确定或已过期的转达可重发，请刷新回执')
    await this.store.thread(record.threadId)
    if (!record.text) throw new StewardError(409, '旧转达缺少原文，请人工重新发起')
    const { spaceId, requirementId, node } = record.delegation
    const context: DelegationContext = { threadId: record.threadId, delegations: [] }
    const result = node
      ? await this.askNode(spaceId, node, record.text, context)
      : await this.askLead(spaceId, requirementId, record.text, context)
    await this.store.append('delegation-audit.jsonl', { action: 'resend', messageId, newMessageId: result.messageId, reason, at: timestamp(this.deps) })
    return result
  }

  async askLead(spaceId: string, requirementId: string, text: string, context: DelegationContext): Promise<StewardDelegation> {
    const space = await this.deps.open(spaceId)
    if (!(await space.stores.workspaces.getRequirement(requirementId))) throw new StewardError(404, '需求不存在，请检查引用')
    return this.deliver({ spaceId, requirementId }, text, context, {
      send: () => space.postToLead(requirementId, `${text}\n\n来源：/solo?thread=${context.threadId}`),
      watch: (notify) => space.onChat(requirementId, (message) => notify((id) => leadReceipt(message, id))),
    })
  }

  async askNode(spaceId: string, { runId, nodeId }: StewardNodeTarget, text: string, context: DelegationContext, interrupt?: boolean): Promise<StewardDelegation> {
    const space = await this.deps.open(spaceId)
    const { nodes } = space
    if (!nodes) throw new StewardError(503, '这个空间还不能向节点转话，请用 ask_lead 转给 Lead')
    const run = await space.stores.runs.get(runId)
    if (!run) throw new StewardError(404, '运行不存在，请用 requirement_status 核对运行编号')
    const node = { runId, nodeId, title: nodeId }
    const read: ReadReceipt = (id) => nodes.receipt(node, id)
    return this.deliver({ spaceId, requirementId: run.requirementId, node }, text, context, {
      send: async () => {
        const sent = await nodes.send(node, text, interrupt)
        node.title = sent.title
        return sent.messageId
      },
      watch: (notify) => nodes.watch(node, () => notify(read)),
      read,
    })
  }

  private async deliver(target: Pick<StewardDelegation, 'spaceId' | 'requirementId' | 'node'>, text: string, context: DelegationContext, channel: Channel): Promise<StewardDelegation> {
    const startedAt = Date.now()
    let actorId: string | undefined
    try { actorId = this.deps.actingUser?.() ?? this.userId } catch { actorId = await this.resolveActorId({ threadId: context.threadId }) }
    const delegation: StewardDelegation = { ...target, messageId: `uncertain-${randomUUID()}`, status: 'sent', at: timestamp(this.deps) }
    const record: DelegationRecord = { delegation, threadId: context.threadId, text, sentAt: delegation.at, ...(actorId ? { actorId } : {}) }
    context.delegations.push(delegation)
    const waitMs = Math.min(MAX_WAIT_MS, this.deps.leadTimeoutMs ?? DEFAULT_WAIT_MS)
    const remainingWait = () => Math.max(1, waitMs - (Date.now() - startedAt))
    let resolveWait!: (delegation: StewardDelegation) => void
    const wait = new Promise<StewardDelegation>(resolve => { resolveWait = resolve })
    let sent = false, finished = false, waitResolved = false, returnedAsync = false
    let waitTimer: ReturnType<typeof setTimeout> | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let expiryTimer: ReturnType<typeof setTimeout> | undefined
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined
    const early: ReadReceipt[] = []
    let updates = Promise.resolve()
    const finishWait = (asyncReturn: boolean) => {
      if (waitResolved) return
      waitResolved = true
      if (asyncReturn) returnedAsync = true
      clearTimeout(waitTimer)
      clearTimeout(graceTimer)
      this.pendingSync.delete(delegation.messageId)
      resolveWait(delegation)
    }
    const receive = (read: ReadReceipt) => {
      if (!sent) { early.push(read); return }
      updates = updates.then(async () => {
        if (finished) return
        const receipt = await read(delegation.messageId)
        if (!receipt || !advance(delegation, receipt)) return
        if (!hasAnswer(receipt.status)) {
          clearTimeout(expiryTimer)
          startWatchdog()
          await this.save(record, context)
          // 对方已确认接手：仅留短暂宽限给快任务，长任务立刻返回，避免死等撞上 MCP 客户端超时
          if (!waitResolved) {
            clearTimeout(graceTimer)
            graceTimer = setTimeout(() => { if (!finished) finishWait(true) }, Math.min(TAKEN_GRACE_MS, remainingWait()))
          }
          return
        }
        finished = true
        clearTimeout(waitTimer)
        clearTimeout(graceTimer)
        if (!returnedAsync) record.resumedAt = receipt.at
        await this.save(record, context)
        cleanup()
        if (returnedAsync) this.settle({ ...record, delegation: { ...delegation } })
        else finishWait(false)
      }).catch(error => {
        delegation.status = 'uncertain'; delegation.reply = `回执保存失败：${String(error)}`
        cleanup(); finishWait(false)
      })
    }
    const startWatchdog = () => {
      clearTimeout(watchdogTimer)
      watchdogTimer = setTimeout(() => { void this.recheck(delegation.messageId).then(again => again ? startWatchdog() : cleanup()) }, WATCHDOG_MS)
      watchdogTimer.unref()
    }
    const unsubscribe = channel.watch(receive)
    const cleanup = () => {
      unsubscribe()
      clearTimeout(waitTimer)
      clearTimeout(graceTimer)
      clearTimeout(expiryTimer)
      clearTimeout(watchdogTimer)
      this.pendingSync.delete(delegation.messageId)
      this.cleanups.delete(cleanup)
    }
    this.cleanups.add(cleanup)
    try {
      delegation.messageId = await channel.send()
      this.pendingSync.add(delegation.messageId)
      sent = true
    } catch (error) {
      cleanup()
      // 没权限、没接执行器、节点收不了消息：明确没发出去，直接告诉模型。别的错误可能已经送达，留下记录由人决定要不要重发
      if (error instanceof StewardError) {
        context.delegations.splice(context.delegations.indexOf(delegation), 1)
        throw error
      }
      delegation.status = 'uncertain'; delegation.reply = `发送结果不确定：${String(error)}；请检查${delegation.node ? '节点会话' : '群聊'}后决定是否重发`
      await this.save(record, context)
      return delegation
    }
    await this.save(record, context)
    waitTimer = setTimeout(() => { if (!finished) finishWait(true) }, remainingWait())
    if (delegation.node) startWatchdog()
    else {
      expiryTimer = setTimeout(() => {
        updates = updates.then(async () => {
          if (delegation.status !== 'sent') return
          delegation.status = 'expired'; delegation.at = timestamp(this.deps)
          await this.save(record, context)
          cleanup(); finishWait(true)
        }).catch(() => { cleanup(); finishWait(true) })
      }, EXPIRES_MS)
      expiryTimer.unref()
    }
    for (const read of early) receive(read)
    if (channel.read) receive(channel.read)
    return wait
  }

  /** 重启后续上的转达：有动静就查一次，有了结论就不再听。 */
  private follow(record: DelegationRecord, space: StewardSpace): void {
    const { delegation } = record
    let queued = false
    let updates = Promise.resolve()
    const poke = () => {
      if (queued) return
      queued = true
      updates = updates.then(async () => {
        queued = false
        await this.refreshOne(delegation.messageId)
        const current = await this.record(delegation.messageId)
        if (!current || settled(current.delegation)) cleanup()
      }).catch(() => cleanup())
    }
    const off = delegation.node
      ? space.nodes?.watch(delegation.node, poke) ?? (() => {})
      : space.onChat(delegation.requirementId, (message) => { if (message.replyTo === delegation.messageId) poke() })
    let timer: ReturnType<typeof setTimeout>
    const later = (ms: number) => {
      timer = setTimeout(() => { void this.recheck(delegation.messageId).then(again => again ? later(WATCHDOG_MS) : cleanup()) }, ms)
      timer.unref()
    }
    const cleanup = () => { off(); clearTimeout(timer); this.cleanups.delete(cleanup) }
    this.cleanups.add(cleanup)
    later(delegation.node || delegationStatus(delegation.status) === 'taken'
      ? WATCHDOG_MS
      : Math.max(1, EXPIRES_MS - (Date.parse(timestamp(this.deps)) - Date.parse(delegation.at))))
  }

  /** 很久没动静时主动查一次，返回要不要接着等：节点停了就有结论，没结论就是还在跑；Lead 停了不会留话，等满一次就收。 */
  private async recheck(messageId: string): Promise<boolean> {
    try {
      await this.refreshOne(messageId)
      const current = await this.record(messageId)
      return Boolean(current?.delegation.node && !settled(current.delegation))
    } catch { return false }
  }

  private async refreshOne(messageId: string): Promise<void> {
    const record = await this.record(messageId)
    if (record && await this.check(record)) this.settle(record)
  }

  /** 查一条转达的回执，有变化就存；刚等到回复、又没人在同步等着它，返回 true。 */
  private async check(record: DelegationRecord): Promise<boolean> {
    const { delegation } = record
    const before = JSON.stringify(delegation)
    const prior = delegationStatus(delegation.status)
    delegation.status = prior
    // 节点的回执只会落定一次，不用每次把旧的都重读一遍
    if (delegation.node && settled(delegation)) return false
    const space = await this.runWithActor(record, () => this.space(delegation.spaceId))
    if (!space) return false
    if (delegation.node) {
      const receipt = await space.nodes?.receipt(delegation.node, delegation.messageId)
      if (receipt) advance(delegation, receipt)
    } else {
      for (const message of await space.stores.chat.list(delegation.requirementId)) {
        const receipt = leadReceipt(message, delegation.messageId)
        if (receipt) advance(delegation, receipt)
      }
      if (delegation.status === 'sent' && Date.parse(timestamp(this.deps)) - Date.parse(record.sentAt) >= EXPIRES_MS) {
        delegation.status = 'expired'; delegation.at = timestamp(this.deps)
      }
    }
    if (before !== JSON.stringify(delegation)) await this.save(record)
    return !hasAnswer(prior) && hasAnswer(delegation.status) && !record.resumedAt && !this.pendingSync.has(delegation.messageId)
  }

  private settle(record: DelegationRecord): void {
    void Promise.resolve(this.onSettled?.(record)).catch(() => {})
  }

  /** 把旧消息里的 answered / failed 归一化；旧消息仍可用于显式重发。 */
  private async adoptLegacy(): Promise<void> {
    for (const thread of await this.store.threads('', null)) for (const message of await this.store.messages(thread.id)) {
      for (const delegation of message.delegations ?? []) if (!(await this.record(delegation.messageId))) {
        const actorId = await this.resolveActorId({ threadId: thread.id })
        const space = await this.runWithActor({ threadId: thread.id, actorId }, () => this.space(delegation.spaceId))
        if (!space) continue
        const original = (await space.stores.chat.list(delegation.requirementId)).find(item => item.id === delegation.messageId)
        await this.store.write(this.file(delegation.messageId), { delegation: { ...delegation }, threadId: thread.id, text: original?.text ?? '', sentAt: delegation.at, ...(actorId ? { actorId } : {}) } satisfies DelegationRecord)
      }
    }
  }

  private async save(record: DelegationRecord, context?: DelegationContext): Promise<void> {
    await this.store.write(this.file(record.delegation.messageId), record)
    await this.store.serial(async () => {
      if (!(await this.store.read(`threads/${stewardId(record.threadId)}.json`))) return
      if (context) await context.onDelegation?.({ ...record.delegation })
      for (const message of await this.store.messages(record.threadId)) {
        if (!message.delegations?.some(item => item.messageId === record.delegation.messageId)) continue
        message.delegations = message.delegations.map(item => item.messageId === record.delegation.messageId ? { ...record.delegation } : item)
        await this.store.saveMessage(message)
        this.store.emit(record.threadId, { type: 'delegation', messageId: message.id, delegation: { ...record.delegation } })
      }
    })
    await this.store.feed({ type: 'delegation', at: timestamp(this.deps), threadId: record.threadId, delegation: { ...record.delegation } })
  }

  private file(messageId: string): string { return `delegations/${sha256(messageId)}.json` }

  private async resolveActorId(record: Pick<DelegationRecord, 'actorId' | 'threadId'>): Promise<string | undefined> {
    if (record.actorId) return record.actorId
    const messages = await this.store.messages(record.threadId).catch(() => [])
    const human = [...messages].reverse().find((m) => m.author?.type === 'human')?.author
    return human?.type === 'human' ? human.id : undefined
  }

  private async runWithActor<T>(record: Pick<DelegationRecord, 'actorId' | 'threadId'>, fn: () => Promise<T>): Promise<T> {
    if (!this.deps.runAs) return fn()
    const actorId = await this.resolveActorId(record)
    return actorId ? this.deps.runAs(actorId, fn) : fn()
  }

  private async space(spaceId: string): Promise<StewardSpace | undefined> {
    try { return await this.deps.open(spaceId) } catch (error) {
      // 已归档、移除或不可读的空间可能还有旧回执。不删除历史，也不阻塞其他会话。
      if (error instanceof StewardError && (error.status === 403 || error.status === 404)) return undefined
      throw error
    }
  }
}
