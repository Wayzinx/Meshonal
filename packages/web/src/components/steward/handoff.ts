import type { RequirementCreateRequest, StewardMessage, StewardRuntime, UserDevice } from '@meshonal/core'
import type { HandoffLink } from '../../api/source-m4'
import { replyText } from './handoff-text'
import { canReadOnly, findTarget, talkBlocker } from './talk'

export type ContextRange = 'reply' | 'turn' | 'recent'
export const MAX_HANDOFF = 12_000

// 截止所点的回复。只取正文，绝不序列化附件、引用对象、工具记录或待批准操作。
export function handoffContext(messages: StewardMessage[], anchor: StewardMessage, range: ContextRange) {
  const end = messages.findIndex((m) => m.threadId === anchor.threadId && m.id === anchor.id)
  const parts: string[] = []
  let turns = 0
  for (let i = end; i >= 0; i--) {
    const m = messages[i]!
    if (m.threadId !== anchor.threadId || m.role === 'system' || m.kind === 'handover') break
    const text = !m.status || m.status === 'done' ? replyText(m) : ''
    if (text) {
      const label = m.role === 'user' ? '我的问题' : '之前的回复'
      parts.unshift(range === 'reply' ? text : `${label}\n${text}`)
    }
    if (range === 'reply' || (m.role === 'user' && ++turns === (range === 'turn' ? 1 : 3))) break
  }
  const full = parts.join('\n\n')
  if (full.length <= MAX_HANDOFF) return { text: full, trimmed: false }
  // 保留最后一轮的结论，避免切开 emoji。
  const prefix = '（前文已截短）\n'
  return { text: prefix + full.slice(prefix.length - MAX_HANDOFF).replace(/^[\uDC00-\uDFFF]/, ''), trimmed: true }
}

export function continuationBlocker(runtime: StewardRuntime | undefined, devices: UserDevice[] | null | undefined) {
  if (!runtime?.device) return
  if (devices === undefined) return '正在读取设备状态'
  const blocker = talkBlocker(runtime, devices ?? [])
  if (blocker) return blocker
  const { dir } = findTarget(runtime, devices ?? [])
  if (runtime.dir && !dir) return '原目录已不可用，请重新选择目录'
  if (runtime.workspace === 'worktree' && !dir?.git) return '请选择 Git 仓库或切换工作方式'
  if (runtime.readOnly && !canReadOnly(runtime.harness)) return '此 Agent 不支持只读，请换一个 Agent'
}

// 新设备首次选中时默认只读。用户仍可用目录菜单明确选择写入方式。
export function continuationTarget(next?: StewardRuntime, prev?: StewardRuntime) {
  if (!next?.device || (next.device === prev?.device && next.harness === prev?.harness)) return next
  if (!canReadOnly(next.harness) || next.workspace === 'worktree') return next
  return { ...next, readOnly: true }
}

export function spaceRequest(title: string, body: string, acceptance: string, workflowId?: string): RequirementCreateRequest {
  const checks = acceptance.trim()
  const description = [body.trim(), checks && `## 验收标准\n\n${checks}`].filter(Boolean).join('\n\n')
  return {
    title: title.trim(), description, reason: '从个人会话提交',
    start: !!workflowId, ...(workflowId ? { workflowId, budget: {} } : {}),
  }
}

export type { HandoffLink } from '../../api/source-m4'

export const linkKey = (l: HandoffLink) => JSON.stringify([l.from, l.message, l.to, l.space, l.requirement])

// 正常交接由 Hub 保存。网络失败只在本标签页暂存待同步的 ID，不缓存对话、附件或需求正文。
const storageKey = (user: string) => 'meshonal.personal.handoffs.v2:' + user
export function readHandoffs(user = ''): HandoffLink[] {
  try {
    const rows: unknown = JSON.parse(sessionStorage.getItem(storageKey(user)) ?? '[]')
    if (Array.isArray(rows)) return rows.filter((r) => r && typeof r.from === 'string' && typeof r.message === 'string' &&
      (typeof r.to === 'string' || (typeof r.space === 'string' && typeof r.requirement === 'string'))).slice(0, 50)
  } catch { /* 禁止存储时仍可交接 */ }
  return []
}

export function saveHandoff(link: HandoffLink, user = '', done = false) {
  const { from, message, to, space, requirement } = link
  const prev = readHandoffs(user).filter((row) => linkKey(row) !== linkKey(link))
  const next = done ? prev : [{ from, message, to, space, requirement }, ...prev].slice(0, 50)
  try { sessionStorage.setItem(storageKey(user), JSON.stringify(next)) } catch { /* 当前页面仍显示回执 */ }
  return next
}

export function mergeHandoffs(thread: string, remote: HandoffLink[], pending: HandoffLink[]) {
  const synced = new Set(remote.map(linkKey))
  const local = pending.filter((l) => (l.from === thread || l.to === thread) && !synced.has(linkKey(l)))
  return { links: [...local, ...remote], pending: local }
}

export function createRequestId() {
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('')
}
