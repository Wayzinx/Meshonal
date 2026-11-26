import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Usage } from '@taktflow/core'

/**
 * Codex 原生子 agent 的计量与可见性。
 *
 * 为什么需要：Codex CLI 自带 spawn_agent，模型会自己决定分出子 agent（使用者全局 AGENTS.md 里一句
 * "建议拆给多个 sub agent" 就足以让每个节点都分）。但 `codex exec --json` 的事件流里既没有 spawn_agent，
 * 也没有子 agent 的用量——turn.completed 只报主会话。结果是节点详情里看不到子 agent，token 也少记：
 * 真实运行里一个执行节点主会话 958 万输入 token，两个子 agent 另花了 421 万，全部没有入账，预算也管不到。
 *
 * 做法：子 agent 的会话记录和主会话一样落在 CODEX_HOME/sessions 下，session_meta 里带 parent_thread_id。
 * 一轮结束后按这个关系把本轮新分出的子会话找出来，读它们自己记的累计用量。读的是 CLI 的本地记录格式，
 * 不是公开接口：读不到、格式变了一律当作没有子 agent，绝不能让计量把节点搞失败。
 */
export interface CodexSessionStats {
  id: string
  /** 模型请求次数（每次工具调用后都会带着全部上下文再请求一次）。 */
  requests: number
  /** 单次请求输入 token 的最大值，即会话上下文的峰值。 */
  peakContextTokens: number
  contextWindow?: number
  usage: Usage
}
export interface CodexSubagent extends CodexSessionStats {
  parentId: string
  /** 子 agent 的路径名，如 /root/evidence。 */
  path: string
  depth: number
}

interface Rollout { id: string; parentId?: string; path: string; depth: number; startedAt: number; lines: string[] }

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0

function parse(line: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(line)) } catch { return undefined }
}

async function readRollout(file: string): Promise<Rollout | undefined> {
  const lines = (await readFile(file, 'utf8')).split('\n')
  // session_meta 固定在前几行；找不到就不是能识别的会话记录。
  for (const line of lines.slice(0, 5)) {
    const record = parse(line)
    if (record?.type !== 'session_meta') continue
    const meta = object(record.payload)
    const spawn = object(object(object(meta.source).subagent).thread_spawn)
    const id = typeof meta.id === 'string' ? meta.id : undefined
    if (!id) return undefined
    const parentId = [meta.parent_thread_id, spawn.parent_thread_id].find((value): value is string => typeof value === 'string')
    const path = [meta.agent_path, spawn.agent_path].find((value): value is string => typeof value === 'string') ?? id
    return { id, parentId, path, depth: number(spawn.depth) || 1, startedAt: Date.parse(String(meta.timestamp ?? record.timestamp ?? '')) || 0, lines }
  }
  return undefined
}

function stats(rollout: Rollout): CodexSessionStats {
  let requests = 0, peak = 0, window: number | undefined
  let total: Record<string, unknown> = {}
  for (const line of rollout.lines) {
    if (!line.includes('"token_count"')) continue
    const payload = object(parse(line)?.payload)
    if (payload.type !== 'token_count') continue
    const info = object(payload.info), last = object(info.last_token_usage)
    if (number(last.input_tokens) > 0) { requests++; peak = Math.max(peak, number(last.input_tokens)) }
    if (number(info.model_context_window) > 0) window = number(info.model_context_window)
    if (Object.keys(object(info.total_token_usage)).length) total = object(info.total_token_usage)
  }
  return { id: rollout.id, requests, peakContextTokens: peak, ...(window === undefined ? {} : { contextWindow: window }),
    usage: { inputTokens: number(total.input_tokens), outputTokens: number(total.output_tokens), cachedTokens: number(total.cached_input_tokens) } }
}

const day = (time: number) => {
  const date = new Date(time)
  return join(String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'))
}

/**
 * 找出某个主会话在 since 之后分出的全部子 agent（含子 agent 再分出的），以及主会话自己的上下文统计。
 * since 用来排除同一会话被 resume 时上一轮已经入过账的子 agent。
 */
export async function readCodexSessions(threadId: string, options: { home?: string; since: number; now?: number }): Promise<{ main?: CodexSessionStats; subagents: CodexSubagent[] }> {
  const root = join(options.home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions')
  const now = options.now ?? Date.now()
  // 目录按本地日期分：前后各多看一天，跨零点的运行和时区差都覆盖到。
  const days = new Set<string>()
  for (let time = options.since - 86_400_000; time <= now + 86_400_000; time += 86_400_000) days.add(day(time))
  const rollouts: Rollout[] = []
  for (const dir of days) {
    let names: string[]
    try { names = await readdir(join(root, dir)) } catch { continue }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const file = join(root, dir, name)
      try {
        // 本轮开始前就没再动过的记录不可能属于本轮；主会话自己靠文件名里的 id 认。
        if ((await stat(file)).mtimeMs < options.since - 5_000 && !name.includes(threadId)) continue
        const rollout = await readRollout(file)
        if (rollout) rollouts.push(rollout)
      } catch { /* 单个文件读不了不影响其余 */ }
    }
  }
  const main = rollouts.find((rollout) => rollout.id === threadId && !rollout.parentId)
  const subagents: CodexSubagent[] = []
  const seen = new Set([threadId])
  for (let frontier = [threadId]; frontier.length;) {
    const next: string[] = []
    for (const rollout of rollouts) {
      if (!rollout.parentId || !frontier.includes(rollout.parentId) || seen.has(rollout.id) || rollout.startedAt < options.since - 5_000) continue
      seen.add(rollout.id)
      next.push(rollout.id)
      subagents.push({ ...stats(rollout), parentId: rollout.parentId, path: rollout.path, depth: rollout.depth })
    }
    frontier = next
  }
  return { ...(main ? { main: stats(main) } : {}), subagents }
}

export function addUsage(base: Usage | undefined, extra: Usage[]): Usage | undefined {
  if (!extra.length) return base
  const total: Usage = { ...(base ?? { inputTokens: 0, outputTokens: 0 }) }
  for (const usage of extra) {
    total.inputTokens += usage.inputTokens
    total.outputTokens += usage.outputTokens
    if (usage.cachedTokens !== undefined || total.cachedTokens !== undefined) total.cachedTokens = (total.cachedTokens ?? 0) + (usage.cachedTokens ?? 0)
  }
  return total
}

const count = (value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2)}M` : value >= 1000 ? `${Math.round(value / 1000)}K` : String(value)

/** 给人看的一句话：主会话上下文用到多少、分了几个子 agent、各花了多少。 */
export function describeCodexSessions(main: CodexSessionStats | undefined, subagents: CodexSubagent[]): string | undefined {
  const parts: string[] = []
  if (main?.requests) {
    const share = main.contextWindow ? `／窗口 ${count(main.contextWindow)}（${Math.round(main.peakContextTokens / main.contextWindow * 100)}%）` : ''
    parts.push(`主会话 ${main.requests} 次模型请求，上下文峰值 ${count(main.peakContextTokens)}${share}`)
  }
  if (subagents.length) {
    parts.push(`Codex 原生子 agent ${subagents.length} 个，用量已计入本节点：${subagents.map((agent) =>
      `${agent.path}（${agent.requests} 次请求，输入 ${count(agent.usage.inputTokens)}，上下文峰值 ${count(agent.peakContextTokens)}）`).join('；')}`)
  }
  return parts.length ? parts.join('。') : undefined
}
