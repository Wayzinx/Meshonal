import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, DispatchWait, NodeKind, NodeStatus, Timestamp, Usage } from '../types.js'
import { withFileLock } from '../store/file-lock.js'
import { assertNoSymlinks, readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { assertNodeId, runDir } from '../store/paths.js'
import { sha256 } from '../util/hash.js'
import { collectSecrets, createRedactor } from '../util/redact.js'
import type { NodeSessionTurn } from './node-session.js'

export type NodeFollowupMode = 'readonly' | 'workspace'
export type NodeFollowupStatus = 'running' | 'done' | 'stopped' | 'error'
export type NodeFollowupImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface NodeFollowupImage {
  id: string
  name: string
  mediaType: NodeFollowupImageMediaType
  size: number
  /** 落盘文件名（位于 node-followups/attachments/ 下），仅服务端内部解析用。 */
  file?: string
}

export interface NodeFollowupImageUpload {
  name: string
  mediaType: NodeFollowupImageMediaType
  dataBase64: string
}

export interface NodeFollowupTool {
  id: string
  tool: string
  input: string
  output?: string
  ok?: boolean
  ms?: number
}

export interface NodeFollowupTurn {
  id: string
  status: NodeFollowupStatus
  userText: string
  /** 随本轮消息一起发送给 Agent 的图片附件元数据（实际二进制按 id 经专用接口读取）。 */
  images?: NodeFollowupImage[]
  actor: Extract<Actor, { type: 'human' }>
  mode: NodeFollowupMode
  createdAt: Timestamp
  endedAt?: Timestamp
  resumed: boolean
  harness: string
  model?: string
  sessionId?: string
  deviceId?: string
  reply: string
  thinking?: string
  tools: NodeFollowupTool[]
  usage?: Usage
  error?: string
}

export interface NodeFollowupRecord {
  runId: string
  nodeId: string
  updatedAt: Timestamp
  sessionRef?: { harness: string; sessionId: string; deviceId?: string }
  turns: NodeFollowupTurn[]
}

export interface NodeSessionThreadView {
  runId: string
  nodeId: string
  nodeStatus: NodeStatus
  nodeKind: NodeKind
  title: string
  role?: string
  sessionRef?: { harness: string; sessionId: string; deviceId?: string }
  cwd?: string
  liveTurn: NodeSessionTurn | null
  canLiveSteer: boolean
  canFollowup: boolean
  followupReason?: string
  nativeResume: boolean
  resumeCommand?: string
  activeTurnId?: string
  turns: NodeFollowupTurn[]
}

export interface RunAgentSessionSummary {
  nodeId: string
  title: string
  kind: NodeKind
  role?: string
  status: NodeStatus
  harness?: string
  sessionId?: string
  deviceId?: string
  liveTurn: boolean
  waitingUntil?: number
  /** 还没开始干活：在排队等名额，或等额度、服务恢复。 */
  waiting?: DispatchWait
  activeFollowup: boolean
  messageCount: number
  followupCount: number
  lastActivityAt?: Timestamp
}

/** 节点续聊附件目录（独立落在 node-followups/attachments 下，不影响原运行产物与审计链）。 */
export function nodeFollowupAttachmentsDir(stores: ProjectStores, runId: string): string {
  return join(runDir(stores.meshonalDir, runId), 'node-followups', 'attachments')
}

/** 节点结束后的派生续聊独立落盘，不写入原 run 的 events.jsonl，保持原运行审计哈希链冻结。 */
export function nodeFollowupStore(stores: ProjectStores, runId: string, nodeId: string) {
  const dir = join(runDir(stores.meshonalDir, runId), 'node-followups')
  const file = join(dir, `${sha256(assertNodeId(nodeId))}.json`)
  const redact = (text: string) => createRedactor(collectSecrets(undefined, stores.config.providers))(text)
  const read = async (): Promise<NodeFollowupRecord | undefined> => {
    await assertNoSymlinks(stores.meshonalDir, file)
    return readJsonFile<NodeFollowupRecord>(file)
  }
  const mutate = async <T>(fn: (current: NodeFollowupRecord) => Promise<{ next: NodeFollowupRecord; result: T }> | { next: NodeFollowupRecord; result: T }): Promise<T> => {
    await assertNoSymlinks(stores.meshonalDir, file)
    return withFileLock(file, async () => {
      const current = (await readJsonFile<NodeFollowupRecord>(file)) ?? { runId, nodeId, updatedAt: new Date().toISOString(), turns: [] }
      const { next, result } = await fn(current)
      await writeFileAtomic(file, JSON.stringify(next, null, 2))
      return result
    })
  }
  return { file, read, mutate, redact }
}

export async function listNodeFollowups(stores: ProjectStores, runId: string): Promise<Map<string, NodeFollowupRecord>> {
  const dir = join(runDir(stores.meshonalDir, runId), 'node-followups')
  const out = new Map<string, NodeFollowupRecord>()
  let entries: string[]
  try { entries = await readdir(dir) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw error
  }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    const file = join(dir, name)
    try {
      await assertNoSymlinks(stores.meshonalDir, file)
      const record = await readJsonFile<NodeFollowupRecord>(file)
      if (record?.nodeId) out.set(record.nodeId, record)
    } catch { /* 跳过损坏条目，不阻断会话列表 */ }
  }
  return out
}
