import { sha256 } from '../util/hash.js'
import type { StewardStore } from './store.js'

/** 前置记忆总预算：10 KiB 约等于 ~3K 中文 token，避免每次会话开场即撑爆上下文。 */
export const DEFAULT_UPFRONT_BUDGET_BYTES = 10 * 1024

export const MEMORY_FILES = {
  instructions: 'memory/instructions.md',
  openTasks: 'memory/open-tasks.md',
  notesIndex: 'memory/notes/index.md',
} as const

export interface StewardMemoryView {
  instructions: string
  openTasks: string
  notesIndex: string
  legacyProfile: string
  totalBytes: number
  budgetBytes: number
  overBudget: boolean
  hash: string
  promptSection: string
}

export async function readStewardMemory(
  store: StewardStore,
  budgetBytes = DEFAULT_UPFRONT_BUDGET_BYTES,
): Promise<StewardMemoryView> {
  const [instructions, openTasks, notesIndex, legacyProfile] = await Promise.all([
    store.text(MEMORY_FILES.instructions),
    store.text(MEMORY_FILES.openTasks),
    store.text(MEMORY_FILES.notesIndex),
    store.text('profile.md'),
  ])
  const profile = legacyProfile.trim() === instructions.trim() ? '' : legacyProfile
  const totalBytes = [instructions, openTasks, notesIndex, profile].reduce((sum, value) => sum + Buffer.byteLength(value), 0)
  const sections: string[] = []
  if (instructions.trim()) sections.push(`### 显式指令与偏好\n${instructions.trim()}`)
  if (openTasks.trim()) sections.push(`### 未完事项与待跟进\n${openTasks.trim()}`)
  if (notesIndex.trim()) sections.push(`### 长期笔记索引\n${notesIndex.trim()}`)
  if (legacyProfile.trim() && legacyProfile.trim() !== instructions.trim()) sections.push(`### 用户当前档案（与整理笔记冲突时以此为准）\n${legacyProfile.trim()}`)
  const promptSection = sections.join('\n\n')
  const hash = sha256(JSON.stringify([instructions, openTasks, notesIndex, profile]))
  return {
    instructions,
    openTasks,
    notesIndex,
    legacyProfile,
    totalBytes,
    budgetBytes,
    overBudget: totalBytes > budgetBytes,
    hash,
    promptSection,
  }
}

export async function writeStewardMemoryFile(
  store: StewardStore,
  slot: keyof typeof MEMORY_FILES,
  content: string,
): Promise<void> {
  const normalized = content.trim() ? `${content.trim()}\n` : ''
  await store.writeText(MEMORY_FILES[slot], normalized)
}

export async function writeStewardNote(store: StewardStore, slug: string, content: string): Promise<string> {
  const safe = slug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  if (!safe) throw new Error('笔记名称不合法')
  const path = `memory/notes/${safe}.md`
  await store.writeText(path, `${content.trim()}\n`)
  return path
}

export async function appendOpenTask(store: StewardStore, item: string): Promise<boolean> {
  const line = item.trim().startsWith('-') ? item.trim() : `- ${item.trim()}`
  if (line.length <= 2) return false
  const current = await store.text(MEMORY_FILES.openTasks)
  const existing = current.split('\n').map(l => l.trim()).filter(Boolean)
  if (existing.includes(line)) return false
  const next = [...existing, line].join('\n') + '\n'
  await store.writeText(MEMORY_FILES.openTasks, next)
  return true
}

/** 确定性压缩文本行（去空行与完全重复条目，保留人类显式条目顺序）。 */
export function compactMarkdownLines(text: string, maxBytes: number): string {
  const seen = new Set<string>()
  const kept: string[] = []
  let bytes = 0
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    const key = line.trim()
    if (!key) continue
    if (seen.has(key)) continue
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1
    if (bytes + lineBytes > maxBytes) break
    seen.add(key)
    kept.push(line)
    bytes += lineBytes
  }
  return kept.length ? `${kept.join('\n')}\n` : ''
}
