import type { GraphNode, NodeDetail, NodeFollowupTurn, RunDelivery, RunSummary } from '@meshonal/core'
import { actionKind } from '../../lib/actions'
import { fmtTokens } from '../../lib/format'
import { previewHref } from '../../lib/preview'
import type { SessionAttempt, SessionToolItem } from './session-turns'

export type InspectorTabId = 'code' | 'terminal' | 'browser' | 'media' | 'subagents'

export interface TerminalCommandItem {
  id: string
  command: string
  cwd?: string
  output?: string
  exitCode?: number
  ok?: boolean
  running: boolean
  ms?: number
  ts: string
  source: 'run' | 'followup'
}

export interface InlineDiffLine {
  kind: 'ctx' | 'add' | 'del' | 'hunk'
  text: string
}

export interface InlineEditDiff {
  filePath: string
  mode: 'edit' | 'write' | 'patch'
  add: number
  del: number
  lines: InlineDiffLine[]
  truncated?: boolean
}

export interface MediaPreviewItem {
  id: string
  title: string
  path?: string
  version?: number
  kind: 'artifact' | 'inline'
  dataUrl?: string
  svg?: string
  ts?: string
  sourceToolId?: string
}

export interface BrowserTargetItem {
  id: string
  label: string
  url: string
  kind: 'delivery' | 'visited'
  embeddable: boolean
  ts?: string
  sourceToolId?: string
}

export interface SubagentCallItem {
  id: string
  title: string
  role?: string
  harness?: string
  prompt?: string
  summary?: string
  status: 'running' | 'succeeded' | 'failed'
  ms?: number
  ts: string
  targetRunId?: string
  targetNodeId?: string
}

export interface SessionInspectorModel {
  commands: TerminalCommandItem[]
  failedCommands: number
  media: MediaPreviewItem[]
  browserTargets: BrowserTargetItem[]
  subagents: SubagentCallItem[]
  runningSubagents: number
  terminalCwd?: string
  resumeCommand?: string
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|svg|avif)$/i
const MAX_DIFF_LINES = 80

function tryJson(raw: string): Record<string, unknown> | null {
  const s = raw.trim()
  if (!s.startsWith('{') && !s.startsWith('[')) return null
  try {
    const parsed = JSON.parse(s) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function pickStr(obj: Record<string, unknown> | null, keys: string[]): string | undefined {
  if (!obj) return undefined
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v
  }
  return undefined
}

function parseExitCode(output?: string): number | undefined {
  if (!output) return undefined
  const obj = tryJson(output)
  if (obj) {
    for (const k of ['exitCode', 'exit_code', 'code', 'status']) {
      if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) return obj[k]
    }
  }
  const m = /(?:exit(?:ed)?(?:\s+with)?\s+code|exit_code|返回码|退出码)[:\s=]+(-?\d+)/i.exec(output)
  return m ? Number(m[1]) : undefined
}

/** 识别命令类工具，提取命令行、工作目录与退出码，供内联终端卡片与右侧终端聚合面板共用。 */
export function parseTerminalCommand(
  tool: string,
  input: string,
  output?: string,
): { command: string; cwd?: string; exitCode?: number } | null {
  if (actionKind(tool) !== 'command') return null
  const obj = tryJson(input)
  const command = pickStr(obj, ['command', 'cmd', 'script', 'CommandLine', 'command_line']) ?? input.trim()
  if (!command) return null
  const cwd = pickStr(obj, ['cwd', 'workdir', 'workingDirectory', 'dir'])
  const exitCode = parseExitCode(output)
  return { command, cwd, exitCode }
}

function parseUnifiedPatchLines(patch: string): { lines: InlineDiffLine[]; add: number; del: number; truncated: boolean } {
  const raw = patch.split('\n')
  const lines: InlineDiffLine[] = []
  let add = 0
  let del = 0
  for (const line of raw) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('@@')) {
      if (lines.length < MAX_DIFF_LINES) lines.push({ kind: 'hunk', text: line })
    } else if (line.startsWith('+')) {
      add++
      if (lines.length < MAX_DIFF_LINES) lines.push({ kind: 'add', text: line.slice(1) })
    } else if (line.startsWith('-')) {
      del++
      if (lines.length < MAX_DIFF_LINES) lines.push({ kind: 'del', text: line.slice(1) })
    } else if (lines.length < MAX_DIFF_LINES) {
      lines.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line })
    }
  }
  return { lines, add, del, truncated: raw.length > MAX_DIFF_LINES }
}

/** 将 Edit / Write / apply_patch 等文件编辑工具解析为结构化统一 Diff 行，替代难以阅读的原始 JSON。 */
export function parseInlineEditDiff(tool: string, input: string): InlineEditDiff | null {
  if (actionKind(tool) !== 'edit') return null
  const obj = tryJson(input)
  if (!obj) {
    // apply_patch 有时直接传 unified diff 文本
    if (/^(?:\*\*\* Begin Patch|diff --git|@@ )/m.test(input)) {
      const fileMatch = /(?:\*\*\* (?:Update|Add|Delete) File: |^\+\+\+ b\/)(.+)$/m.exec(input)
      const parsed = parseUnifiedPatchLines(input)
      if (!parsed.lines.length) return null
      return {
        filePath: fileMatch?.[1]?.trim() || 'patch',
        mode: 'patch',
        add: parsed.add,
        del: parsed.del,
        lines: parsed.lines,
        truncated: parsed.truncated,
      }
    }
    return null
  }

  const filePath = pickStr(obj, ['file_path', 'filePath', 'path', 'Path', 'target_file', 'filename']) ?? '未命名文件'
  const patch = pickStr(obj, ['patch', 'diff', 'unified_diff'])
  if (patch) {
    const parsed = parseUnifiedPatchLines(patch)
    if (parsed.lines.length) {
      return { filePath, mode: 'patch', add: parsed.add, del: parsed.del, lines: parsed.lines, truncated: parsed.truncated }
    }
  }

  const oldStr = pickStr(obj, ['old_string', 'oldString', 'old_text', 'Target', 'target', 'search'])
  const newStr = pickStr(obj, ['new_string', 'newString', 'new_text', 'Replacement', 'replacement', 'replace'])
  if (oldStr !== undefined || newStr !== undefined) {
    const delLines = oldStr ? oldStr.split('\n') : []
    const addLines = newStr ? newStr.split('\n') : []
    const lines: InlineDiffLine[] = []
    for (const l of delLines) {
      if (lines.length < MAX_DIFF_LINES) lines.push({ kind: 'del', text: l })
    }
    for (const l of addLines) {
      if (lines.length < MAX_DIFF_LINES) lines.push({ kind: 'add', text: l })
    }
    return {
      filePath,
      mode: 'edit',
      add: addLines.length,
      del: delLines.length,
      lines,
      truncated: delLines.length + addLines.length > MAX_DIFF_LINES,
    }
  }

  const content = pickStr(obj, ['content', 'Content', 'text', 'code'])
  if (content !== undefined) {
    const addLines = content.split('\n')
    const lines: InlineDiffLine[] = addLines.slice(0, MAX_DIFF_LINES).map((text) => ({ kind: 'add', text }))
    return {
      filePath,
      mode: 'write',
      add: addLines.length,
      del: 0,
      lines,
      truncated: addLines.length > MAX_DIFF_LINES,
    }
  }

  return null
}

/** 识别子 Agent / 委派调用，提取角色、任务摘要和可钻取的目标 runId/nodeId。 */
export function parseSubagentCall(
  tool: string,
  input: string,
  output: string | undefined,
  opts: { id: string; ok?: boolean; running: boolean; ms?: number; ts: string },
): SubagentCallItem | null {
  const lower = tool.toLowerCase()
  const isSub =
    actionKind(tool) === 'delegate' ||
    /(?:subagent|spawn|agent|task|subflow|delegate)/i.test(lower)
  if (!isSub) return null
  // 排除纯查询类的 task list 工具（如 list_tasks）
  if (/^(?:list|get|read|search)_/.test(lower) && !/subagent|spawn/.test(lower)) return null

  const obj = tryJson(input)
  const outObj = output ? tryJson(output) : null
  const plainInput = !obj ? input.trim() : ''
  const pathBase = plainInput
    ? plainInput.split('/').filter(Boolean).at(-1)?.replace(/[-_]+/g, ' ').trim() || plainInput
    : undefined
  const depthVal = typeof outObj?.depth === 'number' ? outObj.depth : undefined
  const role =
    pickStr(obj, ['role', 'Role', 'subagent_type', 'agent', 'agentId', 'type', 'TypeName']) ??
    (depthVal !== undefined ? `子代理 · L${depthVal}` : undefined)
  const title =
    pickStr(obj, ['description', 'title', 'name', 'task', 'goal', 'Role', 'role']) ??
    (pathBase ? pathBase : role ? `子 Agent · ${role}` : tool)
  const prompt =
    pickStr(obj, ['prompt', 'Prompt', 'instruction', 'message', 'Message', 'input']) ??
    (plainInput && plainInput !== title ? plainInput : undefined)
  const harness = pickStr(obj, ['harness', 'model', 'Model']) ?? pickStr(outObj, ['harness', 'model'])
  const targetRunId =
    pickStr(outObj, ['runId', 'taskRunId', 'subRunId']) ??
    pickStr(obj, ['runId', 'taskRunId']) ??
    /(run-[\w-]+)/.exec(output ?? '')?.[1]
  const targetNodeId = pickStr(outObj, ['nodeId', 'targetNodeId']) ?? pickStr(obj, ['nodeId'])

  // Codex / 原生子代理回执常见统计字段（requests / inputTokens / outputTokens / peakContextTokens）
  let metricSummary: string | undefined
  if (outObj && (typeof outObj.requests === 'number' || typeof outObj.inputTokens === 'number')) {
    const parts: string[] = []
    if (typeof outObj.requests === 'number') parts.push(`${outObj.requests} 次请求`)
    const inTok = typeof outObj.inputTokens === 'number' ? outObj.inputTokens : 0
    const outTok = typeof outObj.outputTokens === 'number' ? outObj.outputTokens : 0
    if (inTok + outTok > 0) parts.push(`${fmtTokens(inTok + outTok)} tok`)
    if (typeof outObj.cachedTokens === 'number' && outObj.cachedTokens > 0) {
      parts.push(`缓存 ${fmtTokens(outObj.cachedTokens)}`)
    }
    if (typeof outObj.peakContextTokens === 'number' && outObj.peakContextTokens > 0) {
      parts.push(`峰值上下文 ${fmtTokens(outObj.peakContextTokens)}`)
    }
    if (parts.length) metricSummary = parts.join(' · ')
  }

  const summary =
    pickStr(outObj, ['summary', 'result', 'output', 'message']) ??
    metricSummary ??
    (output && output.trim() && !output.trim().startsWith('{') ? output.trim().slice(0, 180) : undefined)

  return {
    id: opts.id,
    title: title.length > 72 ? `${title.slice(0, 71)}…` : title,
    role,
    harness,
    prompt,
    summary,
    status: opts.running ? 'running' : opts.ok === false ? 'failed' : 'succeeded',
    ms: opts.ms,
    ts: opts.ts,
    targetRunId,
    targetNodeId,
  }
}

const DATA_IMAGE_RE = /data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]{24,}/g
const URL_RE = /https?:\/\/[^\s"'<>)\]}]+/g

function extractInlineMedia(toolId: string, output: string | undefined, ts: string): MediaPreviewItem[] {
  if (!output) return []
  const items: MediaPreviewItem[] = []
  let idx = 0
  for (const m of output.matchAll(DATA_IMAGE_RE)) {
    items.push({
      id: `inline-${toolId}-${idx++}`,
      title: `工具输出截图 #${idx}`,
      kind: 'inline',
      dataUrl: m[0],
      ts,
      sourceToolId: toolId,
    })
    if (items.length >= 4) break
  }
  const trimmed = output.trim()
  if (!items.length && trimmed.startsWith('<svg') && trimmed.includes('</svg>')) {
    items.push({
      id: `svg-${toolId}`,
      title: 'SVG 输出预览',
      kind: 'inline',
      svg: trimmed,
      ts,
      sourceToolId: toolId,
    })
  }
  return items
}

function isEmbeddableUrl(url: string): boolean {
  try {
    const u = new URL(url, 'http://127.0.0.1')
    if (url.startsWith('/api/')) return true
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '0.0.0.0'
  } catch {
    return false
  }
}

function normalizeTools(attempts: SessionAttempt[], turns: NodeFollowupTurn[]): Array<SessionToolItem & { source: 'run' | 'followup' }> {
  const out: Array<SessionToolItem & { source: 'run' | 'followup' }> = []
  for (const a of attempts) {
    for (const item of a.items) {
      if (item.kind !== 'work') continue
      for (const step of item.steps) {
        if (step.kind === 'tool') out.push({ ...step.tool, source: 'run' })
      }
    }
  }
  for (const turn of turns) {
    for (const t of turn.tools) {
      out.push({
        id: `fu-${turn.id}-${t.id}`,
        tool: t.tool,
        input: t.input,
        output: t.output,
        ok: t.ok,
        ms: t.ms,
        seqStart: 0,
        ts: turn.createdAt,
        running: turn.status === 'running' && t.ok === undefined,
        source: 'followup',
      })
    }
  }
  return out
}

/** 聚合节点会话的终端命令、图片产物、浏览器预览与子 Agent 调用，驱动右侧多标签 Inspector。 */
export function buildSessionInspectorModel(params: {
  runId: string
  nodeId: string
  detail: NodeDetail
  attempts: SessionAttempt[]
  turns?: NodeFollowupTurn[]
  delivery?: RunDelivery | null
  childRuns?: RunSummary[]
  siblingNodes?: GraphNode[]
  cwd?: string
  resumeCommand?: string
  followupImageHref?: (turnId: string, imageId: string) => string
}): SessionInspectorModel {
  const { runId, nodeId, detail, attempts, turns = [], delivery, childRuns = [], siblingNodes = [], cwd, resumeCommand, followupImageHref } = params
  const allTools = normalizeTools(attempts, turns)

  const commands: TerminalCommandItem[] = []
  const media: MediaPreviewItem[] = []
  const mediaSeen = new Set<string>()
  const browserTargets: BrowserTargetItem[] = []
  const urlSeen = new Set<string>()
  const subagents: SubagentCallItem[] = []

  // 1. 交付产物里的网页入口（服务端 preview 端口，可直接 iframe 内嵌预览）
  for (const entry of delivery?.entries ?? []) {
    const url =
      typeof location !== 'undefined'
        ? previewHref(runId, entry)
        : `/api/runs/${encodeURIComponent(runId)}/preview?path=${encodeURIComponent(entry)}`
    if (urlSeen.has(url)) continue
    urlSeen.add(url)
    browserTargets.push({
      id: `delivery-${entry}`,
      label: entry,
      url,
      kind: 'delivery',
      embeddable: true,
    })
  }

  // 2. 节点输出里的图片 / SVG 产物
  for (const out of detail.outputs ?? []) {
    if (!IMAGE_EXT.test(out.path)) continue
    const key = `${out.path}@${out.version}`
    if (mediaSeen.has(key)) continue
    mediaSeen.add(key)
    const base = out.path.split('/').at(-1) ?? out.path
    media.push({
      id: `art-${key}`,
      title: base,
      path: out.path,
      version: out.version,
      kind: 'artifact',
    })
  }

  // 2b. 派生续聊中用户附带发送的图片
  if (followupImageHref) {
    for (const turn of turns) {
      for (const img of turn.images ?? []) {
        const href = followupImageHref(turn.id, img.id)
        if (!href) continue
        const key = `fu-img:${turn.id}:${img.id}`
        if (mediaSeen.has(key)) continue
        mediaSeen.add(key)
        media.push({
          id: key,
          title: img.name,
          kind: 'inline',
          dataUrl: href,
          ts: turn.createdAt,
        })
      }
    }
  }

  // 3. 扫描所有工具调用，提取终端命令、网页访问、内联图片与子 Agent 委派
  for (const t of allTools) {
    const cmd = parseTerminalCommand(t.tool, t.input, t.output)
    if (cmd) {
      commands.push({
        id: t.id,
        command: cmd.command,
        cwd: cmd.cwd,
        output: t.output,
        exitCode: cmd.exitCode,
        ok: t.ok,
        running: t.running,
        ms: t.ms,
        ts: t.ts,
        source: t.source,
      })
    }

    const sub = parseSubagentCall(t.tool, t.input, t.output, {
      id: t.id,
      ok: t.ok,
      running: t.running,
      ms: t.ms,
      ts: t.ts,
    })
    if (sub) subagents.push(sub)

    for (const img of extractInlineMedia(t.id, t.output, t.ts)) {
      media.push(img)
    }

    if (actionKind(t.tool) === 'web' || /browser|playwright|navigate|open_url/i.test(t.tool)) {
      const obj = tryJson(t.input)
      const directUrl = pickStr(obj, ['url', 'Url', 'href', 'target'])
      const candidates = [directUrl, ...(t.input.match(URL_RE) ?? []), ...(t.output?.match(URL_RE) ?? [])].filter(
        (u): u is string => Boolean(u),
      )
      for (const rawUrl of candidates.slice(0, 2)) {
        const clean = rawUrl.replace(/[.,;]+$/, '')
        if (urlSeen.has(clean)) continue
        urlSeen.add(clean)
        browserTargets.push({
          id: `web-${t.id}-${browserTargets.length}`,
          label: clean.replace(/^https?:\/\//, ''),
          url: clean,
          kind: 'visited',
          embeddable: isEmbeddableUrl(clean),
          ts: t.ts,
          sourceToolId: t.id,
        })
      }
    }
  }

  // 4. 关联同运行下该节点派生出的子节点（planner / loop 展开）或子流程运行
  for (const n of siblingNodes) {
    if (n.parent !== nodeId) continue
    subagents.push({
      id: `node-${n.id}`,
      title: n.title,
      role: n.role,
      harness: n.harness,
      summary: n.summary ?? n.error,
      status: n.status === 'running' ? 'running' : n.status === 'failed' || n.status === 'blocked' ? 'failed' : 'succeeded',
      ms: n.activeMs,
      ts: n.startedAt ?? '',
      targetRunId: runId,
      targetNodeId: n.id,
    })
  }
  for (const cr of childRuns) {
    if (cr.parentNodeId !== nodeId) continue
    subagents.push({
      id: `run-${cr.runId}`,
      title: cr.workflowTitle ?? cr.workflowId,
      role: 'subflow',
      summary: `已完成 ${cr.progress.done}/${cr.progress.total}`,
      status: cr.status === 'running' ? 'running' : cr.status === 'failed' ? 'failed' : 'succeeded',
      ts: cr.startedAt,
      targetRunId: cr.runId,
    })
  }

  return {
    commands,
    failedCommands: commands.filter((c) => c.ok === false || (c.exitCode !== undefined && c.exitCode !== 0)).length,
    media,
    browserTargets,
    subagents,
    runningSubagents: subagents.filter((s) => s.status === 'running').length,
    ...(cwd ? { terminalCwd: cwd } : {}),
    ...(resumeCommand ? { resumeCommand } : {}),
  }
}
