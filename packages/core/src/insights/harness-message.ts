import type { Actor } from '../types.js'

export interface PlanEntry {
  title: string
  status?: string
}

export type NormalizedHarnessMessage =
  | { kind: 'human'; text: string }
  | { kind: 'prompt'; text: string }
  | { kind: 'reply'; text: string }
  | { kind: 'thought'; text: string }
  | { kind: 'context_usage'; used: number; size?: number }
  | { kind: 'plan'; summary: string; items?: PlanEntry[] }
  | { kind: 'noise'; raw: string; tag?: string }
  | { kind: 'system'; text: string }

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/**
 * 统一解析各家 Harness（ACP / Codex / Claude Code / CLI）上报的 harness.message，
 * 把原始协议帧归一化为语义块，供会话视图、人类 Trace 与 AI 轨迹投影共用。
 */
export function normalizeHarnessMessage(
  role: 'assistant' | 'user' | 'system',
  text: string,
  actorType?: Actor['type'],
): NormalizedHarnessMessage {
  if (actorType === 'human') return { kind: 'human', text }
  if (role === 'user') return { kind: 'prompt', text }
  if (role === 'assistant') return { kind: 'reply', text }

  const trimmed = text.trim()
  if (!trimmed) return { kind: 'noise', raw: text, tag: 'empty' }

  // 1. ACP 协议封装帧：[ACP <kind>] <json>
  const acpMatch = /^\[ACP ([a-z_]+)\]\s*([\s\S]*)$/.exec(trimmed)
  if (acpMatch) {
    const tag = acpMatch[1]!
    const rest = acpMatch[2]!.trim()
    const payload = parseJsonObject(rest)

    if (tag === 'thought') {
      const thought = asString(payload?.text) ?? asString(payload?.thinking) ?? rest
      return thought ? { kind: 'thought', text: thought } : { kind: 'noise', raw: text, tag }
    }

    if (tag === 'usage_update') {
      const used = asNumber(payload?.used)
      const size = asNumber(payload?.size)
      if (used !== undefined) return { kind: 'context_usage', used, ...(size !== undefined ? { size } : {}) }
      return { kind: 'noise', raw: text, tag }
    }

    if (tag === 'plan') {
      const entries = Array.isArray(payload?.entries) ? payload.entries : Array.isArray(payload?.items) ? payload.items : undefined
      if (entries?.length) {
        const items: PlanEntry[] = []
        for (const item of entries) {
          if (!item || typeof item !== 'object') continue
          const obj = item as Record<string, unknown>
          const title = asString(obj.content) ?? asString(obj.title) ?? asString(obj.text)
          if (!title) continue
          const status = asString(obj.status)
          items.push(status ? { title, status } : { title })
        }
        if (items.length) {
          return { kind: 'plan', summary: `计划 ${items.length} 步`, items }
        }
      }
      return { kind: 'noise', raw: text, tag }
    }

    if (tag === 'compaction' || tag === 'update' || tag === 'tool_call_update' || tag === 'content') {
      return { kind: 'noise', raw: text, tag }
    }
  }

  // 2. Codex / Claude / 通用 JSON 协议行
  const obj = parseJsonObject(trimmed)
  if (obj) {
    const type = asString(obj.type)
    if (type === 'reasoning' || type === 'thinking') {
      const thought = asString(obj.text) ?? asString(obj.thinking)
      if (thought) return { kind: 'thought', text: thought }
    }
    if (type === 'turn.started' || type === 'thread.started' || type === 'thinking_tokens' || type === 'ping' || type === 'heartbeat') {
      return { kind: 'noise', raw: text, tag: type }
    }
    if (type === 'error') {
      const msg = asString(obj.message) ?? ''
      if (
        msg.startsWith('Codex is ignoring') ||
        msg.startsWith('Under-development features enabled') ||
        msg.includes('unrecognized configuration settings')
      ) {
        return { kind: 'noise', raw: text, tag: 'cli_warning' }
      }
      if (msg) return { kind: 'system', text: msg }
    }
    if (asString(obj.sessionUpdate) === 'usage_update') {
      const used = asNumber(obj.used)
      const size = asNumber(obj.size)
      if (used !== undefined) return { kind: 'context_usage', used, ...(size !== undefined ? { size } : {}) }
    }
  }

  return { kind: 'system', text: trimmed }
}
