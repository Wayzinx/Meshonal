import { randomUUID } from 'node:crypto'
import type { StewardHandoverCursor, StewardMessage, StewardThread } from '../api.js'
import type { ChatMessage } from '../types.js'
import { extractJsonBlock } from '../util/json-block.js'
import { estimateTokens } from '../util/tokens.js'
import { stewardActor, type StewardDeps } from './contracts.js'
import { DEFAULT_UPFRONT_BUDGET_BYTES, readStewardMemory, writeStewardMemoryFile } from './memory.js'
import type { StewardStore } from './store.js'

export const DEFAULT_ROTATE_PCT = 60
export const DEFAULT_CONTEXT_WINDOW = 128_000
const MIN_MESSAGES_FOR_HANDOVER = 4

export function sliceMessagesAfterHandover(
  messages: StewardMessage[],
  cursor?: StewardHandoverCursor,
): StewardMessage[] {
  if (!cursor?.messageId) return messages
  const idx = messages.findIndex(item => item.id === cursor.messageId)
  if (idx === -1) return messages
  return messages.slice(idx + 1)
}

export function shouldTriggerHandover(input: {
  inputTokens?: number
  messages: ChatMessage[]
  contextWindow?: number
  rotatePct?: number
  messagesSinceHandover: number
}): { trigger: boolean; tokenPct: number } {
  const rotatePct = input.rotatePct ?? DEFAULT_ROTATE_PCT
  if (rotatePct <= 0) return { trigger: false, tokenPct: 0 }
  const windowSize = Math.max(8_000, input.contextWindow ?? DEFAULT_CONTEXT_WINDOW)
  const usedTokens = input.inputTokens && input.inputTokens > 0
    ? input.inputTokens
    : input.messages.reduce((sum, item) => sum + estimateTokens(item.content), 0)
  const tokenPct = Math.min(100, Math.round((usedTokens / windowSize) * 100))
  const trigger = input.messagesSinceHandover >= MIN_MESSAGES_FOR_HANDOVER && tokenPct >= rotatePct
  return { trigger, tokenPct }
}

function fallbackHandoverSummary(messages: StewardMessage[]): string {
  const recent = messages.filter(m => m.role !== 'system' && m.text.trim()).slice(-6)
  const lines = recent.map(m => `${m.role === 'user' ? '成员' : '管家'}：${m.text.replace(/\s+/g, ' ').trim().slice(0, 80)}`)
  return lines.length ? `交接前近期要点：${lines.join('；')}`.slice(0, 300) : '已自动归档前序会话上下文并开启新窗口。'
}

export interface PerformHandoverInput {
  store: StewardStore
  thread: StewardThread
  messages: StewardMessage[]
  tokenPct: number
  at: string
  chat?: StewardDeps['chat']
  budgetBytes?: number
}

/**
 * 无损换班：在不暴露任何业务写工具的前提下，将关键决定与未完事项写入 memory/，
 * 在原会话中追加一条 kind='handover' 锚点分割线，后续对话从锚点之后装载。
 */
export async function performStewardHandover(input: PerformHandoverInput): Promise<{
  cursor: StewardHandoverCursor
  anchor: StewardMessage
}> {
  const { store, thread, messages, tokenPct, at, chat, budgetBytes = DEFAULT_UPFRONT_BUDGET_BYTES } = input
  const currentMemory = await readStewardMemory(store, budgetBytes)
  let summary = fallbackHandoverSummary(messages)

  if (chat) {
    const transcript = messages
      .filter(m => m.kind !== 'handover')
      .slice(-24)
      .map(m => `[${m.role}] ${m.text.slice(0, 600)}`)
      .join('\n')
    const prompt: ChatMessage[] = [
      {
        role: 'system',
        content: [
          '你是记忆交接助手。当前会话上下文即将达到上限，请把需要跨会话保留的要点整理进 JSON。',
          `memory 三份文件总计不得超过 ${budgetBytes} 字节；保留所有用户显式要求，不要编造事实。`,
          '只输出 JSON：{"summary":"不超过260字交接摘要","instructions":"可选，完整更新后的显式指令","openTasks":"可选，完整更新后的未完事项","notesIndex":"可选，完整更新后的笔记索引"}',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `现有记忆：\n${currentMemory.promptSection || '（空）'}\n\n待交接对话：\n${transcript}`,
      },
    ]
    try {
      const response = await chat({ model: '', messages: prompt, tools: [] })
      const replyText = response.message?.content ?? ''
      const extracted = extractJsonBlock(replyText)
      const parsed = (extracted ?? JSON.parse(replyText)) as {
        summary?: unknown
        instructions?: unknown
        openTasks?: unknown
        notesIndex?: unknown
      }
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
        summary = parsed.summary.trim().slice(0, 300)
      }
      if (typeof parsed.instructions === 'string') await writeStewardMemoryFile(store, 'instructions', parsed.instructions)
      if (typeof parsed.openTasks === 'string') await writeStewardMemoryFile(store, 'openTasks', parsed.openTasks)
      if (typeof parsed.notesIndex === 'string') await writeStewardMemoryFile(store, 'notesIndex', parsed.notesIndex)
    } catch {
      // 交接模型调用失败或 JSON 无效时静默回退到确定性摘要，绝不中断主对话
    }
  }

  const nextMemory = await readStewardMemory(store, budgetBytes)
  const anchor: StewardMessage = {
    id: randomUUID(),
    threadId: thread.id,
    role: 'system',
    kind: 'handover',
    author: stewardActor,
    at,
    text: `已无损换班（上下文占用约 ${tokenPct}%）。${summary}`,
    status: 'done',
  }
  const cursor: StewardHandoverCursor = {
    messageId: anchor.id,
    at,
    summary,
    tokenPct,
    memoryHash: nextMemory.hash,
  }
  await store.serial(async () => {
    await store.saveMessage(anchor)
    const latest = await store.read<StewardThread>(`threads/${thread.id}.json`)
    if (latest) {
      latest.handoverCursor = cursor
      latest.updatedAt = at
      await store.write(`threads/${thread.id}.json`, latest)
    }
  })
  store.emit(thread.id, { type: 'message', message: anchor })
  return { cursor, anchor }
}
