import type { ProjectStores } from '../interfaces.js'
import { compactMarkdownLines } from '../steward/memory.js'
import type { ChatMessage } from '../types.js'

const DEFAULT_LEAD_NOTES_MAX_BYTES = 8 * 1024

export interface LeadHandoverResult {
  compacted: boolean
  previousBytes: number
  nextBytes: number
}

/**
 * 需求 Lead 备忘压缩交接：当 lead-notes.md 超过预算时精简去重并写回新版本。
 * 平台人工审批决定始终从 stores.attention 确定性读取，不受备忘压缩影响。
 */
export async function compactLeadNotes(
  stores: ProjectStores,
  requirementId: string,
  options: {
    maxBytes?: number
    chat?: (input: { messages: ChatMessage[]; tools: [] }) => Promise<{ text: string }>
  } = {},
): Promise<LeadHandoverResult> {
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_LEAD_NOTES_MAX_BYTES)
  const raw = (await stores.workspaces.readArtifact({ workspace: requirementId, path: 'lead-notes.md' }))?.toString('utf8') ?? ''
  const previousBytes = Buffer.byteLength(raw, 'utf8')
  if (previousBytes <= maxBytes) {
    return { compacted: false, previousBytes, nextBytes: previousBytes }
  }
  let compacted = compactMarkdownLines(raw, maxBytes)
  if (options.chat) {
    try {
      const response = await options.chat({
        messages: [
          { role: 'system', content: `压缩需求 Lead 备忘录至 ${maxBytes} 字节以内，保留关键结论、未解决阻塞与技术约束，不编造授权。直接输出 Markdown。` },
          { role: 'user', content: raw },
        ],
        tools: [],
      })
      if (response.text.trim() && Buffer.byteLength(response.text, 'utf8') <= maxBytes) {
        compacted = `${response.text.trim()}\n`
      }
    } catch {
      // 回退确定性压缩
    }
  }
  const nextBytes = Buffer.byteLength(compacted, 'utf8')
  await stores.workspaces.writeArtifact({
    ref: { workspace: requirementId, path: 'lead-notes.md' },
    kind: 'other',
    content: compacted,
    author: { type: 'system', id: 'lead-handover' },
    reason: `Lead 备忘无损压缩（${previousBytes}B → ${nextBytes}B）`,
  })
  return { compacted: true, previousBytes, nextBytes }
}
