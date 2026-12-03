import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import { AutomationRecords } from '../automations/records.js'
import { safeLessonText } from '../lessons/safety.js'
import { isEnoent } from '../store/fs-utils.js'
import type { ChatMessage } from '../types.js'
import { extractJsonBlock } from '../util/json-block.js'
import type { StewardDeps } from './contracts.js'
import {
  appendOpenTask,
  compactMarkdownLines,
  DEFAULT_UPFRONT_BUDGET_BYTES,
  readStewardMemory,
  writeStewardMemoryFile,
} from './memory.js'
import type { StewardStore } from './store.js'

const ACTIVE_DREAM_FILE = 'dreams/active.json'
const LAST_DREAM_FILE = 'dreams/last.json'
const ACTIVE_DREAM_STALE_MS = 30 * 60_000

export interface DreamAnomaly {
  kind: 'worktree' | 'runs' | 'automation' | 'memory'
  title: string
  detail: string
}

export interface DreamOutcome {
  status: 'done' | 'skipped'
  at: string
  reason?: string
  journalPath?: string
  memoryBytesBefore: number
  memoryBytesAfter: number
  anomalies: DreamAnomaly[]
  lessonsAccepted: string[]
  lessonsRejected: number
}

interface ActiveDreamMarker {
  at: string
  reason: string
}

interface LastDreamRecord {
  at: string
  status: string
  journalPath?: string
}

function journalFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `dreams/${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.md`
}

async function hasActivitySince(store: StewardStore, stores: ProjectStores | undefined, sinceIso: string | undefined): Promise<boolean> {
  if (!sinceIso) return true
  const threads = await store.threads('', null)
  if (threads.some(thread => thread.updatedAt > sinceIso)) return true
  if (stores) {
    const runs = await stores.runs.list()
    if (runs.some(run => (run.endedAt ?? run.startedAt) > sinceIso)) return true
  }
  return false
}

/** 严格只读的环境与资源巡检：绝不自动删除代码仓库或 worktree，只产出异常清单供管家汇报。 */
async function scanEnvironmentHygiene(stores: ProjectStores | undefined, memoryBytesAfter: number, maxBudgetBytes: number): Promise<DreamAnomaly[]> {
  const anomalies: DreamAnomaly[] = []
  if (memoryBytesAfter > maxBudgetBytes) {
    anomalies.push({
      kind: 'memory',
      title: '前置记忆超过预算',
      detail: `当前前置记忆 ${memoryBytesAfter} 字节，超出建议上限 ${maxBudgetBytes} 字节，建议精简 instructions.md / open-tasks.md。`,
    })
  }
  if (!stores) return anomalies

  try {
    const entries = await readdir(join(stores.meshonalDir, 'worktrees'))
    if (entries.length >= 4) {
      anomalies.push({
        kind: 'worktree',
        title: `存在 ${entries.length} 个残留 worktree 目录`,
        detail: `目录：${entries.slice(0, 6).join(', ')}${entries.length > 6 ? '…' : ''}（仅盘点，未自动删除）。`,
      })
    }
  } catch (error) {
    if (!isEnoent(error)) throw error
  }

  const runs = await stores.runs.list()
  const recentFailed = runs.filter(run => run.status === 'failed').slice(-5)
  if (recentFailed.length >= 3) {
    anomalies.push({
      kind: 'runs',
      title: `近期累计 ${recentFailed.length} 次失败运行待排查`,
      detail: `运行：${recentFailed.map(r => `${r.requirementId}/${r.runId}`).join('、')}`,
    })
  }

  const records = await new AutomationRecords(stores).list()
  const byAuto = new Map<string, number>()
  for (const rec of records) {
    if (rec.status === 'failed') byAuto.set(rec.automationId, (byAuto.get(rec.automationId) ?? 0) + 1)
    else if (rec.status === 'ok') byAuto.set(rec.automationId, 0)
  }
  for (const [id, count] of byAuto) {
    if (count >= 3) {
      anomalies.push({
        kind: 'automation',
        title: `自动化 ${id} 连续失败 ${count} 次`,
        detail: '请检查渠道配置、权限或触发条件。',
      })
    }
  }
  return anomalies
}

export interface RunDreamOptions {
  store: StewardStore
  stores?: ProjectStores
  chat?: StewardDeps['chat']
  hygiene?: boolean
  maxBudgetBytes?: number
  force?: boolean
  reason?: string
  now?: () => Date
}

export async function runStewardDream(options: RunDreamOptions): Promise<DreamOutcome> {
  const now = (options.now ?? (() => new Date()))()
  const at = now.toISOString()
  const maxBudgetBytes = Math.max(1024, options.maxBudgetBytes ?? DEFAULT_UPFRONT_BUDGET_BYTES)
  const { store, stores, chat, hygiene = true, force = false, reason = 'schedule' } = options

  const active = await store.read<ActiveDreamMarker>(ACTIVE_DREAM_FILE)
  if (active && Number.isFinite(Date.parse(active.at)) && now.getTime() - Date.parse(active.at) < ACTIVE_DREAM_STALE_MS) {
    const mem = await readStewardMemory(store, maxBudgetBytes)
    return {
      status: 'skipped',
      at,
      reason: '已有正在进行的记忆整理任务，跳过并发执行',
      memoryBytesBefore: mem.totalBytes,
      memoryBytesAfter: mem.totalBytes,
      anomalies: [],
      lessonsAccepted: [],
      lessonsRejected: 0,
    }
  }

  const last = await store.read<LastDreamRecord>(LAST_DREAM_FILE)
  if (!force && !await hasActivitySince(store, stores, last?.at)) {
    const mem = await readStewardMemory(store, maxBudgetBytes)
    return {
      status: 'skipped',
      at,
      reason: '自上次整理以来无新对话或运行活动，零消耗跳过',
      memoryBytesBefore: mem.totalBytes,
      memoryBytesAfter: mem.totalBytes,
      anomalies: [],
      lessonsAccepted: [],
      lessonsRejected: 0,
    }
  }

  await store.write(ACTIVE_DREAM_FILE, { at, reason } satisfies ActiveDreamMarker)
  const before = await readStewardMemory(store, maxBudgetBytes)
  const lessonsAccepted: string[] = []
  let lessonsRejected = 0

  try {
    let instructions = before.instructions || before.legacyProfile
    let openTasks = before.openTasks
    let notesIndex = before.notesIndex

    if (chat) {
      const threads = (await store.threads('', null))
        .filter(t => !last?.at || t.updatedAt > last.at)
        .slice(0, 12)
      const digests = threads.map(t => `- ${t.title}（${t.updatedAt}）：${t.lastMessage ?? ''}`).join('\n')
      const prompt: ChatMessage[] = [
        {
          role: 'system',
          content: [
            '你是夜间记忆整理者（Dream）。整理前置记忆文件，合并重复内容并保持精简。',
            `规则：1) instructions + openTasks + notesIndex 总大小控制在 ${maxBudgetBytes} 字节以内；`,
            '2) 必须保留所有人类显式指令，除非后续有明确推翻；',
            '3) 只返回 JSON：{"instructions":"...","openTasks":"...","notesIndex":"...","lessons":[{"title":"...","body":"..."}]}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `现有记忆：\n${before.promptSection || '（空）'}\n\n近期会话摘要：\n${digests || '（无）'}`,
        },
      ]
      try {
        const res = await chat({ model: '', messages: prompt, tools: [] })
        const replyText = res.message?.content ?? ''
        const extracted = extractJsonBlock(replyText)
        const parsed = (extracted ?? JSON.parse(replyText)) as {
          instructions?: unknown
          openTasks?: unknown
          notesIndex?: unknown
          lessons?: Array<{ title?: unknown; body?: unknown }>
        }
        if (typeof parsed.instructions === 'string') instructions = parsed.instructions
        if (typeof parsed.openTasks === 'string') openTasks = parsed.openTasks
        if (typeof parsed.notesIndex === 'string') notesIndex = parsed.notesIndex
        if (Array.isArray(parsed.lessons)) {
          for (const item of parsed.lessons) {
            if (typeof item.title !== 'string' || typeof item.body !== 'string') continue
            // 复用经验库安全闸：拦截“跳过验证 / 绕过门禁”类有害沉淀
            if (safeLessonText(item.title, item.body)) lessonsAccepted.push(`${item.title.trim()}：${item.body.trim()}`)
            else lessonsRejected++
          }
        }
      } catch {
        // 模型整理失败时降级到确定性去重压缩，保证夜间任务稳态收尾
      }
    }

    const perFileBudget = Math.floor(maxBudgetBytes * 0.45)
    await writeStewardMemoryFile(store, 'instructions', compactMarkdownLines(instructions, perFileBudget))
    await writeStewardMemoryFile(store, 'openTasks', compactMarkdownLines(openTasks, Math.floor(maxBudgetBytes * 0.35)))
    await writeStewardMemoryFile(store, 'notesIndex', compactMarkdownLines(notesIndex, Math.floor(maxBudgetBytes * 0.35)))

    const mid = await readStewardMemory(store, maxBudgetBytes)
    const anomalies = hygiene ? await scanEnvironmentHygiene(stores, mid.totalBytes, maxBudgetBytes) : []
    for (const anomaly of anomalies) {
      await appendOpenTask(store, `[巡检] ${anomaly.title}：${anomaly.detail}`)
    }
    const after = await readStewardMemory(store, maxBudgetBytes)
    const journalPath = journalFileName(now)
    const journal = [
      `# 夜间记忆整理日志（${at}）`,
      '',
      `- 触发原因：${reason}`,
      `- 前置记忆体积：${before.totalBytes} B → ${after.totalBytes} B（预算 ${maxBudgetBytes} B）`,
      `- 候选经验采纳：${lessonsAccepted.length} 条（安全闸拦截 ${lessonsRejected} 条）`,
      ...(anomalies.length
        ? ['', '## 环境与资源巡检异常（只盘点未自动删除）', ...anomalies.map(a => `- [${a.kind}] **${a.title}**：${a.detail}`)]
        : ['', '## 环境与资源巡检', '- 一切正常，无需要人工介入的异常项。']),
      ...(lessonsAccepted.length ? ['', '## 候选经验', ...lessonsAccepted.map(l => `- ${l}`)] : []),
      '',
    ].join('\n')
    await store.writeText(journalPath, journal)
    await store.write(LAST_DREAM_FILE, { at, status: 'done', journalPath } satisfies LastDreamRecord)
    return {
      status: 'done',
      at,
      journalPath,
      memoryBytesBefore: before.totalBytes,
      memoryBytesAfter: after.totalBytes,
      anomalies,
      lessonsAccepted,
      lessonsRejected,
    }
  } finally {
    await store.write(ACTIVE_DREAM_FILE, { at: new Date(0).toISOString(), reason: 'idle' } satisfies ActiveDreamMarker).catch(() => {})
  }
}
