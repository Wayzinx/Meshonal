import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, EventPayloads } from '../types.js'
import { withFileLock } from '../store/file-lock.js'
import { assertNoSymlinks, readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { assertNodeId, runDir } from '../store/paths.js'
import { sha256 } from '../util/hash.js'
import { collectSecrets, createRedactor } from '../util/redact.js'
import { runLiveness } from './lease.js'

export type NodeSessionMode = 'queue' | 'steer'
export interface NodeSessionTurn {
  token: string
  attempt: number
  sessionId: string
  harness: string
  deviceId?: string
  waitingUntil?: number
  queuedSeq?: number
  queuedMode?: NodeSessionMode
}
export type NodeSessionInput = { text: string; waitForReply: boolean; mode?: NodeSessionMode } | { release: true }
type Delivery = { input: NodeSessionInput; seq: number }
type Mailbox = NodeSessionTurn & { waitForReply?: boolean }
export class NodeSessionConflict extends Error {}

// 每个节点只有一个收件窗口。token 标识本轮而不是 vendor session，旧标签页不能把消息发给重试或 fallback。
export function nodeSession(stores: ProjectStores, runId: string, nodeId: string) {
  const file = join(runDir(stores.meshonalDir, runId), 'node-sessions', sha256(assertNodeId(nodeId)) + '.json')
  const read = async () => {
    await assertNoSymlinks(stores.meshonalDir, file)
    return readJsonFile<Mailbox>(file)
  }
  const current = async () => {
    const box = await read()
    if (!box || (box.waitingUntil !== undefined && box.waitingUntil <= Date.now())) return undefined
    const state = await stores.runs.get(runId)
    const node = state?.nodes[nodeId]
    if (node?.status !== 'running' || node.attempts !== box.attempt || node.sessionRef?.sessionId !== box.sessionId || node.sessionRef.harness !== box.harness) return undefined
    return await runLiveness(stores, runId, state) === 'active' ? box : undefined
  }
  const open = async (turn: NodeSessionTurn) => {
    await assertNoSymlinks(stores.meshonalDir, file)
    await withFileLock(file, () => writeFileAtomic(file, JSON.stringify(turn)))
  }
  const close = (token: string): Promise<Delivery | undefined> => withFileLock(file, async () => {
    const box = await read()
    if (box?.token !== token) return undefined
    await rm(file)
    if (box.queuedSeq === undefined) return undefined
    // 正文只有一份：从节点的人类审计事件取，不把可变控制文件中的文本当作用户消息。
    const seq = box.queuedSeq
    const [event] = await stores.events.read(runId, { nodeId, afterSeq: seq - 1 })
    if (event?.seq !== seq || event.actor.type !== 'human') throw new NodeSessionConflict('缺少人工投递记录，已停止续聊。')
    if (event.type === 'log' && (event.data as EventPayloads['log']).message === '人工已结束节点对话，交还工作流。') return { seq, input: { release: true } }
    const message = event.data as EventPayloads['harness.message']
    if (event.type !== 'harness.message' || message.role !== 'user') throw new NodeSessionConflict('纠偏记录与原会话不符。')
    return { seq, input: { text: message.text, waitForReply: box.waitForReply === true, ...(box.queuedMode ? { mode: box.queuedMode } : {}) } }
  })
  return {
    open, close,
    async peekSteer(token: string): Promise<number | undefined> {
      const box = await read().catch(() => undefined)
      return box?.token === token && box.queuedSeq !== undefined && box.queuedMode === 'steer' ? box.queuedSeq : undefined
    },
    async view(): Promise<NodeSessionTurn | null> {
      const box = await current()
      if (!box) return null
      const { waitForReply: _, ...turn } = box
      return turn
    },
    async post(token: string, input: NodeSessionInput, actor: Extract<Actor, { type: 'human' }>) {
      return withFileLock(file, async () => {
        const box = await current()
        if (!box || box.token !== token || box.queuedSeq !== undefined) throw new NodeSessionConflict('本轮会话已变化或已有消息在排队，请刷新后再发送。')
        if ('release' in input && !box.waitingUntil) throw new NodeSessionConflict('节点尚未在等待交还。')
        if ('text' in input) {
          if (!input.text.trim() || input.text.length > 4000) throw new Error('纠偏消息须为 1–4000 字。')
          input = { ...input, text: createRedactor(collectSecrets(undefined, stores.config.providers))(input.text.trim()) }
        }
        const event = 'text' in input
          ? await stores.events.append(runId, { nodeId, actor, type: 'harness.message', data: { role: 'user', text: input.text } })
          : await stores.events.append(runId, { nodeId, actor, type: 'log', data: { level: 'info', message: '人工已结束节点对话，交还工作流。' } })
        const mode: NodeSessionMode | undefined = 'text' in input ? (input.mode === 'steer' && !box.waitingUntil ? 'steer' : 'queue') : undefined
        await writeFileAtomic(file, JSON.stringify({ ...box, queuedSeq: event.seq, ...(mode ? { queuedMode: mode } : {}), waitForReply: 'text' in input && input.waitForReply }))
        return { seq: event.seq }
      })
    },
    async wait(turn: Omit<NodeSessionTurn, 'token'>, signal: AbortSignal, notify: (phase: 'begin' | 'end') => Promise<void>) {
      const token = randomUUID(), waitingUntil = Date.now() + 5 * 60_000
      await open({ ...turn, token, waitingUntil })
      let delivery: Delivery | undefined
      try {
        await notify('begin')
        while (Date.now() < waitingUntil) {
          signal.throwIfAborted()
          const box = await read()
          if (box?.token !== token) throw new NodeSessionConflict('会话已变化，请重新打开节点。')
          if (box.queuedSeq !== undefined) break
          const state = await stores.runs.get(runId)
          if (state?.status !== 'running' || state.nodes[nodeId]?.status !== 'running') throw new NodeSessionConflict('节点已停止或过期，不能继续会话。')
          await sleep(500, undefined, { signal })
        }
      } finally { delivery = await close(token); await notify('end') }
      return delivery
    },
  }
}
