import {
  nodeSession,
  NodeSessionConflict,
  requireRole,
  runLiveness,
  sessionReceipts,
  StewardError,
  type Actor,
  type DelegationReceipt,
  type EventType,
  type NodeFollowupTurn,
  type ProjectStores,
  type StewardNodeTarget,
  type StewardSpaceNodes,
} from '@meshonal/core'
import { HttpError } from './http.js'
import { getNodeSessionThread, nodeFollowupTurn, onNodeFollowupDone, SESSION_KINDS, startNodeFollowup, type RuntimeResolver } from './node-followup-runtime.js'
import { run } from './read-model.js'

/** 正在跑的节点一次最多收这么长的话（core 的 nodeSession.post 同一个上限）。 */
const LIVE_LIMIT = 4000
const FOLLOWUP_LIMIT = 8000
/** 投进在跑会话的消息，编号写成"运行#事件号"；续聊回合用它自己的 ft- 编号。 */
const liveId = (runId: string, seq: number) => `${runId}#${seq}`
const liveSeq = (messageId: string) => Number(/#(\d+)$/.exec(messageId)?.[1]) || undefined
const RECEIPT_EVENTS = new Set<EventType>(['harness.started', 'invocation.finished', 'node.finished', 'node.failed', 'run.finished'])

function followupReceipt(turn: NodeFollowupTurn): DelegationReceipt {
  const at = turn.endedAt ?? turn.createdAt
  if (turn.status === 'running') return { status: 'taken', at }
  if (turn.status === 'done') return { status: 'replied', at, reply: turn.reply || '（没有文字回复）' }
  return { status: 'refused', at, reply: [turn.error ?? '没能回复', turn.reply && `停下前写了：${turn.reply}`].filter(Boolean).join('\n') }
}

/** 总管、管家把话转给节点的执行者（docs/design/46 §10）：在跑的进它的收件窗口，跑完的只读追问一轮。 */
export function stewardNodes(
  stores: ProjectStores,
  by: () => Extract<Actor, { type: 'human' }>,
  relay: '总管' | '管家',
  resolveRuntime?: RuntimeResolver,
): StewardSpaceNodes {
  const liveReceipt = async ({ runId, nodeId }: StewardNodeTarget, seq: number): Promise<DelegationReceipt> => {
    // 先看节点还在不在跑、再读事件：反过来的话，两次读之间收尾的那一轮会被当成没回复
    const state = await run(stores, runId)
    const node = state.nodes[nodeId]
    const going = node?.status === 'running' && await runLiveness(stores, runId, state) === 'active'
    const events = await stores.events.read(runId, { nodeId, afterSeq: seq - 1 })
    const receipt = sessionReceipts(events).get(seq)
    if (receipt?.status === 'replied') return { ...receipt, reply: receipt.reply ?? '（没有文字回复）' }
    if (receipt?.status === 'refused' || going) return receipt ?? { status: 'sent', at: events[0]?.ts ?? state.startedAt }
    return {
      status: 'refused',
      at: node?.endedAt ?? state.endedAt ?? new Date().toISOString(),
      reply: receipt ? '执行者看到了这句话，但还没回复完节点就停了。' : '节点停下时还没轮到这句话，它没有看到。',
    }
  }
  return {
    async send({ runId, nodeId }, message, interrupt) {
      requireRole(stores, by(), 'member', '向节点的执行者转话')
      const text = `${message.trim()}\n\n（由${relay}转达）`
      try {
        const state = await run(stores, runId)
        if (!Object.hasOwn(state.nodes, nodeId)) throw new StewardError(404, `这次运行里没有节点 ${nodeId}，请用 run_status 核对节点 id`)
        const thread = await getNodeSessionThread(stores, state.runId, nodeId, resolveRuntime)
        const { title, liveTurn } = thread
        if (!SESSION_KINDS.has(thread.nodeKind)) throw new StewardError(409, `「${title}」不是 Agent 在做，没有执行者可以回话；看它的结果用 run_trace，要改它用 ask_lead`)
        if (!state.nodes[nodeId]!.attempts) throw new StewardError(409, `「${title}」还没开始，没有执行者可以回话；要改它的做法用 ask_lead`)
        if (text.length > (liveTurn ? LIVE_LIMIT : FOLLOWUP_LIMIT)) throw new StewardError(400, `一次最多转 ${liveTurn ? LIVE_LIMIT : FOLLOWUP_LIMIT} 字，请精简后再转`)
        if (liveTurn) {
          const { seq } = await nodeSession(stores, state.runId, nodeId).post(liveTurn.token, { text, waitForReply: false, mode: interrupt ? 'steer' : 'queue' }, by())
          return { messageId: liveId(state.runId, seq), title }
        }
        if (!thread.canFollowup) throw new StewardError(409, `「${title}」现在收不了话：${thread.followupReason ?? '没有可用的执行器'} 要马上影响它，用 ask_lead`)
        const { turn } = await startNodeFollowup(stores, state.runId, nodeId, { text, mode: 'readonly' }, by(), resolveRuntime)
        return { messageId: turn.id, title }
      } catch (error) {
        if (error instanceof HttpError) throw new StewardError(error.status, error.message)
        if (error instanceof NodeSessionConflict) throw new StewardError(409, error.message)
        throw error
      }
    },
    async receipt(target, messageId) {
      const seq = liveSeq(messageId)
      if (seq) return liveReceipt(target, seq)
      const turn = await nodeFollowupTurn(stores, target.runId, target.nodeId, messageId)
      return turn && followupReceipt(turn)
    },
    watch({ runId, nodeId }, listener) {
      const offs = [
        onNodeFollowupDone(stores, runId, nodeId, listener),
        stores.events.subscribe(runId, (event) => {
          if (RECEIPT_EVENTS.has(event.type) && (!event.nodeId || event.nodeId === nodeId)) listener()
        }),
      ]
      return () => { for (const off of offs) off() }
    },
  }
}
