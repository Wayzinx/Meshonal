import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { basename, join } from 'node:path'
import {
  assertNoSymlinks,
  buildRunGraph,
  collectSecrets,
  createRedactor,
  dispatchQueue,
  listNodeFollowups,
  loadRunGraph,
  nodeFollowupAttachmentsDir,
  nodeFollowupStore,
  nodeSession,
  normalizeHarnessMessage,
  recordConversation,
  ReplayRecorder,
  saveInvocationContext,
  redactValue,
  runLiveness,
  sanitizeJsonReplacer,
  type Actor,
  type Effort,
  type EngineDeps,
  type EventEnvelope,
  type EventPayloads,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessRequest,
  type InvocationStart,
  type NodeFollowupImage,
  type NodeFollowupImageMediaType,
  type NodeFollowupImageUpload,
  type NodeFollowupMode,
  type NodeFollowupRecord,
  type NodeFollowupTurn,
  type NodeSessionThreadView,
  type NodeState,
  type ProjectStores,
  type RunAgentSessionSummary,
  type Usage,
} from '@meshonal/core'
import { HttpError } from './http.js'
import { run, workflow } from './read-model.js'
import { createRemoteHarnessResolver } from './remote-harness.js'

const CONTEXT_BYTES = 24 * 1024
const THINKING_LIMIT = 8000
const READONLY_TURN_TIMEOUT_MS = 20 * 60_000
const WORKSPACE_TURN_TIMEOUT_MS = 45 * 60_000
/** 有执行者可以对话的节点。 */
export const SESSION_KINDS = new Set<string>(['agent', 'review', 'judge'])
export const MAX_FOLLOWUP_IMAGES = 4
export const MAX_FOLLOWUP_IMAGE_BYTES = 6 * 1024 * 1024

const IMAGE_EXTENSIONS: Record<NodeFollowupImageMediaType, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

function matchesImageMagic(mediaType: NodeFollowupImageMediaType, buf: Buffer): boolean {
  if (mediaType === 'image/png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  }
  if (mediaType === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  }
  if (mediaType === 'image/webp') {
    return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  }
  if (mediaType === 'image/gif') {
    const header = buf.subarray(0, 6).toString('ascii')
    return buf.length >= 6 && (header === 'GIF87a' || header === 'GIF89a')
  }
  return false
}

function sanitizeImageName(rawName: string | undefined, fallback: string): string {
  const base = basename((rawName ?? '').replace(/[\r\n\0]/g, '').trim()).slice(0, 120)
  return base || fallback
}

async function saveFollowupImages(
  stores: ProjectStores,
  runId: string,
  turnId: string,
  uploads: NodeFollowupImageUpload[] | undefined,
): Promise<{ stored: NodeFollowupImage[]; harnessImages: Array<{ path: string; name: string; mediaType: NodeFollowupImageMediaType }> }> {
  if (!uploads?.length) return { stored: [], harnessImages: [] }
  if (uploads.length > MAX_FOLLOWUP_IMAGES) throw new HttpError(400, `单次最多发送 ${MAX_FOLLOWUP_IMAGES} 张图片`)

  const decoded: Array<{ id: string; name: string; mediaType: NodeFollowupImageMediaType; ext: string; bytes: Buffer }> = []
  for (let i = 0; i < uploads.length; i++) {
    const item = uploads[i]!
    const ext = IMAGE_EXTENSIONS[item.mediaType]
    if (!ext) throw new HttpError(400, '仅支持 PNG、JPEG、WebP 或 GIF 图片')
    const rawBase64 = item.dataBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').replace(/\s+/g, '')
    if (!rawBase64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawBase64)) throw new HttpError(400, '图片编码格式不合法')
    const bytes = Buffer.from(rawBase64, 'base64')
    if (bytes.length === 0 || bytes.length > MAX_FOLLOWUP_IMAGE_BYTES) {
      throw new HttpError(400, `单张图片大小须在 1 字节至 ${Math.floor(MAX_FOLLOWUP_IMAGE_BYTES / (1024 * 1024))} MB 之间`)
    }
    if (!matchesImageMagic(item.mediaType, bytes)) throw new HttpError(400, '图片文件内容与声明的类型不一致')
    decoded.push({
      id: `img-${i + 1}`,
      name: sanitizeImageName(item.name, `image-${i + 1}${ext}`),
      mediaType: item.mediaType,
      ext,
      bytes,
    })
  }

  const dir = nodeFollowupAttachmentsDir(stores, runId)
  await mkdir(dir, { recursive: true })
  const stored: NodeFollowupImage[] = []
  const harnessImages: Array<{ path: string; name: string; mediaType: NodeFollowupImageMediaType }> = []
  for (let i = 0; i < decoded.length; i++) {
    const item = decoded[i]!
    const file = `${turnId}-${i + 1}-${randomUUID().slice(0, 6)}${item.ext}`
    const fullPath = join(dir, file)
    await assertNoSymlinks(stores.meshonalDir, fullPath)
    await writeFile(fullPath, item.bytes, { mode: 0o600 })
    stored.push({ id: item.id, name: item.name, mediaType: item.mediaType, size: item.bytes.length, file })
    harnessImages.push({ path: fullPath, name: item.name, mediaType: item.mediaType })
  }
  return { stored, harnessImages }
}

function appendImagePathsToPrompt(
  prompt: string,
  images: Array<{ path: string; name: string; mediaType: string }>,
): string {
  if (!images.length) return prompt
  const lines = images.map((img, i) => `${i + 1}. ${img.name} (${img.mediaType}): ${img.path}`)
  return `${prompt}\n\n[用户随本条消息附带了 ${images.length} 张图片文件，请直接读取以下本机路径并结合图片内容回答]\n${lines.join('\n')}`
}

export type RuntimeResolver = (stores: ProjectStores) => Promise<EngineDeps> | EngineDeps

export type NodeFollowupStreamEvent =
  | { type: 'snapshot'; thread: NodeSessionThreadView }
  | { type: 'turn'; turn: NodeFollowupTurn }
  | { type: 'done'; turnId: string; status: NodeFollowupTurn['status'] }

interface ActiveTurn {
  turnId: string
  abort: AbortController
  turn: NodeFollowupTurn
}

const activeTurns = new Map<string, ActiveTurn>()
const subscribers = new Map<string, Set<(event: NodeFollowupStreamEvent) => void>>()

const keyOf = (stores: ProjectStores, runId: string, nodeId: string) => `${stores.projectDir}\0${runId}\0${nodeId}`
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

function clipBytes(text: string, max: number, fromEnd = false): string {
  if (Buffer.byteLength(text) <= max) return text
  const buf = Buffer.from(text)
  return fromEnd
    ? `…${buf.subarray(buf.length - max).toString('utf8').replace(/^\uFFFD+/, '')}`
    : `${buf.subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '')}…`
}

function addUsage(a: Usage | undefined, b: Usage): Usage {
  if (!a) return { ...b }
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(a.cachedTokens !== undefined || b.cachedTokens !== undefined ? { cachedTokens: (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0) } : {}),
    ...(a.costUsd !== undefined || b.costUsd !== undefined ? { costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0) } : {}),
  }
}

function subscribeNode(key: string, listener: (event: NodeFollowupStreamEvent) => void): () => void {
  let set = subscribers.get(key)
  if (!set) { set = new Set(); subscribers.set(key, set) }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (!set.size && subscribers.get(key) === set) subscribers.delete(key)
  }
}

function broadcast(key: string, event: NodeFollowupStreamEvent): void {
  for (const fn of subscribers.get(key) ?? []) {
    try { fn(event) } catch { /* 单个订阅者异常不影响其他监听者 */ }
  }
}

/** 构造本机终端一键接管命令：只对确认支持 CLI resume 的本机 harness 生成，远端不误导。 */
export function buildResumeCommand(harness: string | undefined, sessionId: string | undefined, cwd: string | undefined): string | undefined {
  if (!harness || !sessionId || !cwd || harness.startsWith('remote:')) return undefined
  if (harness === 'claude-code' || harness.startsWith('claude-code.')) {
    return `cd ${shellQuote(cwd)} && claude --resume ${shellQuote(sessionId)}`
  }
  if (harness === 'codex') return `cd ${shellQuote(cwd)} && codex resume ${shellQuote(sessionId)}`
  if (harness === 'trae') return `cd ${shellQuote(cwd)} && traecli resume ${shellQuote(sessionId)}`
  return undefined
}

async function resolveNodeCwd(stores: ProjectStores, node: NodeState): Promise<string> {
  if (node.worktree?.path) {
    try {
      await access(node.worktree.path)
      return node.worktree.path
    } catch { /* worktree 已被清理时退回项目根目录 */ }
  }
  return stores.projectDir
}

function lastInvocation(events: EventEnvelope[]): InvocationStart | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.type === 'invocation.started') return events[i]!.data as InvocationStart
  }
  return undefined
}

function latestSessionRef(node: NodeState, record?: NodeFollowupRecord): { harness: string; sessionId: string; deviceId?: string } | undefined {
  return record?.sessionRef ?? node.sessionRef
}

function resolveHarnessAdapter(
  stores: ProjectStores,
  deps: EngineDeps,
  preferredHarness: string | undefined,
  deviceId: string | undefined,
): { harness: HarnessAdapter; remote: boolean } | undefined {
  if (preferredHarness?.startsWith('remote:')) {
    const inner = preferredHarness.slice('remote:'.length)
    const resolver = deps.resolveRemoteHarness ?? createRemoteHarnessResolver(stores)
    const adapter = resolver({ harness: inner, target: { ...(deviceId ? { nodeId: deviceId } : {}) } })
    return adapter ? { harness: adapter, remote: true } : undefined
  }
  if (preferredHarness && deps.harnesses[preferredHarness]) {
    return { harness: deps.harnesses[preferredHarness]!, remote: false }
  }
  // 找不到原 harness 时兜底选已配置的可用本地 harness（优先支持 resume 的）
  const entries = Object.values(deps.harnesses).filter(h => h.id !== 'mock')
  const fallback = entries.find(h => h.capabilities?.resume) ?? entries[0] ?? Object.values(deps.harnesses)[0]
  return fallback ? { harness: fallback, remote: false } : undefined
}

function canNativelyResume(adapter: HarnessAdapter | undefined, remote: boolean, ref?: { harness: string; sessionId: string }): boolean {
  if (!adapter || !ref?.sessionId || !adapter.capabilities?.resume) return false
  if (adapter.id !== ref.harness) return false
  // 远端 Link 上 Codex 为临时沙箱会话，续原 sessionId 会失败；Claude Code / ACP 声明 resume 可续
  if (remote && ref.harness === 'remote:codex') return false
  return true
}

function buildContextPrompt(
  nodeTitle: string,
  nodeId: string,
  role: string | undefined,
  node: NodeState,
  events: EventEnvelope[],
  priorTurns: NodeFollowupTurn[],
  userText: string,
): string {
  const sections: string[] = [
    `你是工作流节点「${nodeTitle}」（ID: ${nodeId}${role ? `，角色: ${role}` : ''}，当前状态: ${node.status}）的执行者，下面是该节点此前的执行摘要与对话记录，请基于这些上下文继续回答用户问题。`,
  ]
  if (node.summary) sections.push(`节点小结：${node.summary}`)
  if (node.error) sections.push(`节点错误：${node.error}`)
  if (node.outputs.length) sections.push(`节点产物：${node.outputs.map(o => `${o.path}@v${o.version ?? 'latest'}`).join('、')}`)
  const msgs = events
    .filter(e => e.type === 'harness.message')
    .map(e => {
      const data = e.data as EventPayloads['harness.message']
      const norm = normalizeHarnessMessage(data.role, data.text, e.actor.type)
      if (norm.kind === 'noise' || norm.kind === 'context_usage' || norm.kind === 'system') return ''
      if (norm.kind === 'human') return `用户纠偏：${clipBytes(norm.text.trim(), 3000)}`
      if (norm.kind === 'prompt') return `任务输入：${clipBytes(norm.text.trim(), 3000)}`
      if (norm.kind === 'thought') return `思考摘录：${clipBytes(norm.text.trim(), 1200)}`
      if (norm.kind === 'plan') return `执行计划：${norm.summary}`
      return `你的回复：${clipBytes(norm.text.trim(), 3000)}`
    })
    .filter(Boolean)
    .slice(-8)
  if (msgs.length) sections.push(`节点原始对话片段：\n${msgs.join('\n\n')}`)
  const history = priorTurns
    .filter(t => t.status === 'done' || t.status === 'stopped')
    .map(t => `我：${t.userText}${t.images?.length ? `（附带 ${t.images.length} 张图片）` : ''}\n你：${t.reply || '（无文本回复）'}`)
  if (history.length) sections.push(`之前的续聊记录：\n${clipBytes(history.join('\n\n'), 10 * 1024, true)}`)
  return `${clipBytes(sections.join('\n\n'), CONTEXT_BYTES, true)}\n\n---\n\n${userText}`
}

function overlayActive(turns: NodeFollowupTurn[], active?: ActiveTurn): NodeFollowupTurn[] {
  const result = turns.map((t) => {
    if (active && t.id === active.turnId) return structuredClone(active.turn)
    // 服务重启遗留的 running 记录不再有活跃控制器，诚实标为 stopped
    if (t.status === 'running') return { ...t, status: 'stopped' as const, error: t.error ?? '服务已重启，本轮回复未完成' }
    return t
  })
  if (active && !result.some(t => t.id === active.turnId)) result.push(structuredClone(active.turn))
  return result
}

/** 一轮续聊现在的样子；不是这个节点的回合返回 undefined。 */
export async function nodeFollowupTurn(stores: ProjectStores, runId: string, nodeId: string, turnId: string): Promise<NodeFollowupTurn | undefined> {
  const active = activeTurns.get(keyOf(stores, runId, nodeId))
  if (active?.turnId === turnId) return structuredClone(active.turn)
  const record = await nodeFollowupStore(stores, runId, nodeId).read()
  return overlayActive(record?.turns ?? [], active).find((turn) => turn.id === turnId)
}

/** 续聊回合结束时叫一声。 */
export function onNodeFollowupDone(stores: ProjectStores, runId: string, nodeId: string, listener: () => void): () => void {
  return subscribeNode(keyOf(stores, runId, nodeId), (event) => { if (event.type === 'done') listener() })
}

export async function getNodeSessionThread(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  resolveRuntime?: RuntimeResolver,
): Promise<NodeSessionThreadView> {
  const state = await run(stores, runId)
  const snapshot = await workflow(stores, runId)
  const node = Object.hasOwn(state.nodes, nodeId) ? state.nodes[nodeId] : undefined
  if (!node) throw new HttpError(404, '节点不存在')
  const [events, record, liveTurn, graph] = await Promise.all([
    stores.events.read(runId, { nodeId }),
    nodeFollowupStore(stores, runId, nodeId).read(),
    node.status === 'running' ? nodeSession(stores, runId, nodeId).view() : Promise.resolve(null),
    loadRunGraph(stores, runId),
  ])
  const graphNode = buildRunGraph(snapshot, state, graph, events).nodes.find(n => n.id === nodeId)
  const ref = latestSessionRef(node, record)
  const cwd = await resolveNodeCwd(stores, node)
  const key = keyOf(stores, runId, nodeId)
  const active = activeTurns.get(key)
  const turns = overlayActive(record?.turns ?? [], active)

  const inv = lastInvocation(events)
  const preferredHarness = ref?.harness ?? inv?.harness ?? graphNode?.harness
  let nativeResume = false
  let canFollowup = false
  let followupReason: string | undefined

  const liveness = state.status === 'running' ? await runLiveness(stores, runId, state) : undefined
  const activelyRunning = node.status === 'running' && liveness === 'active'
  if (activelyRunning) {
    followupReason = liveTurn ? '节点正在运行，请在上方实时通道发送消息。' : '节点正在执行，请等待会话开放或节点结束后再续聊。'
  } else if (!resolveRuntime) {
    followupReason = '当前服务未接入执行运行时，仅支持回看历史记录。'
  } else {
    const deps = await resolveRuntime(stores)
    const resolved = resolveHarnessAdapter(stores, deps, preferredHarness, ref?.deviceId)
    if (!resolved) {
      followupReason = '当前空间没有可用的执行器，无法发起续聊。'
    } else {
      canFollowup = true
      nativeResume = canNativelyResume(resolved.harness, resolved.remote, ref)
    }
  }

  return {
    runId: state.runId,
    nodeId,
    nodeStatus: node.status,
    nodeKind: graphNode?.kind ?? 'agent',
    title: graphNode?.title ?? nodeId,
    role: graphNode?.role,
    sessionRef: ref,
    cwd,
    liveTurn,
    canLiveSteer: Boolean(liveTurn && !liveTurn.waitingUntil && !liveTurn.queuedSeq),
    canFollowup,
    ...(followupReason ? { followupReason } : {}),
    nativeResume,
    resumeCommand: buildResumeCommand(ref?.harness, ref?.sessionId, cwd),
    ...(active ? { activeTurnId: active.turnId } : {}),
    turns,
  }
}

export async function listRunAgentSessions(stores: ProjectStores, runId: string): Promise<RunAgentSessionSummary[]> {
  const state = await run(stores, runId)
  const snapshot = await workflow(stores, runId)
  const [events, followups, graph] = await Promise.all([
    stores.events.read(runId),
    listNodeFollowups(stores, runId),
    loadRunGraph(stores, runId),
  ])
  const built = buildRunGraph(snapshot, state, graph, events)
  const msgCount = new Map<string, number>()
  const lastEventTs = new Map<string, string>()
  for (const e of events) {
    if (!e.nodeId) continue
    lastEventTs.set(e.nodeId, e.ts)
    if (e.type === 'harness.message') {
      const data = e.data as EventPayloads['harness.message']
      const norm = normalizeHarnessMessage(data.role, data.text, e.actor.type)
      if (norm.kind === 'reply' || norm.kind === 'human' || norm.kind === 'thought') {
        msgCount.set(e.nodeId, (msgCount.get(e.nodeId) ?? 0) + 1)
      }
    }
  }

  const summaries: RunAgentSessionSummary[] = []
  for (const gn of built.nodes) {
    const ns = state.nodes[gn.id]
    if (!ns) continue
    const record = followups.get(gn.id)
    const count = msgCount.get(gn.id) ?? 0
    const ref = latestSessionRef(ns, record)
    const relevant = SESSION_KINDS.has(gn.kind) || Boolean(ref) || count > 0 || Boolean(record?.turns.length)
    if (!relevant) continue
    const live = ns.status === 'running' ? await nodeSession(stores, runId, gn.id).view() : null
    const active = activeTurns.get(keyOf(stores, runId, gn.id))
    const lastTs = [record?.updatedAt, lastEventTs.get(gn.id), ns.endedAt, ns.startedAt].filter(Boolean).sort().at(-1)
    summaries.push({
      nodeId: gn.id,
      title: gn.title,
      kind: gn.kind,
      role: gn.role,
      status: ns.status,
      harness: ref?.harness ?? gn.harness,
      sessionId: ref?.sessionId,
      deviceId: ref?.deviceId,
      liveTurn: Boolean(live),
      ...(live?.waitingUntil ? { waitingUntil: live.waitingUntil } : {}),
      ...(gn.waiting ? { waiting: gn.waiting } : {}),
      activeFollowup: Boolean(active),
      messageCount: count,
      followupCount: record?.turns.length ?? 0,
      ...(lastTs ? { lastActivityAt: lastTs } : {}),
    })
  }
  return summaries
}

export async function startNodeFollowup(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  input: { text: string; mode: NodeFollowupMode; freshSession?: boolean; images?: NodeFollowupImageUpload[] },
  actor: Extract<Actor, { type: 'human' }>,
  resolveRuntime?: RuntimeResolver,
): Promise<{ turn: NodeFollowupTurn }> {
  if (!resolveRuntime) throw new HttpError(501, '当前服务未接入执行运行时，无法继续对话')
  const state = await run(stores, runId)
  const snapshot = await workflow(stores, runId)
  const node = Object.hasOwn(state.nodes, nodeId) ? state.nodes[nodeId] : undefined
  if (!node) throw new HttpError(404, '节点不存在')

  const liveness = state.status === 'running' ? await runLiveness(stores, runId, state) : undefined
  if (node.status === 'running' && liveness === 'active') {
    throw new HttpError(409, '节点正在运行，请在实时会话输入框中发送消息。')
  }

  const key = keyOf(stores, runId, nodeId)
  if (activeTurns.has(key)) {
    throw new HttpError(409, '该节点已有正在进行的续聊回合，请等待回复完成或先停止。')
  }

  const store = nodeFollowupStore(stores, runId, nodeId)
  const [events, existingRecord, deps, graph] = await Promise.all([
    stores.events.read(runId, { nodeId }),
    store.read(),
    resolveRuntime(stores),
    loadRunGraph(stores, runId),
  ])
  const graphNode = buildRunGraph(snapshot, state, graph, events).nodes.find(n => n.id === nodeId)
  const ref = latestSessionRef(node, existingRecord)
  const inv = lastInvocation(events)
  const preferredHarness = ref?.harness ?? inv?.harness ?? graphNode?.harness
  const resolved = resolveHarnessAdapter(stores, deps, preferredHarness, ref?.deviceId)
  if (!resolved) throw new HttpError(409, '当前空间没有可用的执行器，无法发起续聊。')

  const { harness, remote } = resolved
  const useResume = !input.freshSession && canNativelyResume(harness, remote, ref)
  const cwd = await resolveNodeCwd(stores, node)
  const turnId = `ft-${randomUUID().slice(0, 12)}`
  const { stored: savedImages, harnessImages } = await saveFollowupImages(stores, state.runId, turnId, input.images)
  const rawText = input.text.trim()
  const cleanText = store.redact(
    rawText || (savedImages.length === 1 ? '请查看附带的图片' : `请查看附带的 ${savedImages.length} 张图片`),
  )
  const now = new Date().toISOString()
  const turn: NodeFollowupTurn = {
    id: turnId,
    status: 'running',
    userText: cleanText,
    ...(savedImages.length ? { images: savedImages } : {}),
    actor,
    mode: input.mode,
    createdAt: now,
    resumed: useResume,
    harness: harness.id,
    model: inv?.model.reported ?? inv?.model.resolved ?? inv?.model.requested,
    ...(useResume && ref?.sessionId ? { sessionId: ref.sessionId } : {}),
    ...(ref?.deviceId ? { deviceId: ref.deviceId } : {}),
    reply: '',
    tools: [],
  }

  const abort = new AbortController()
  const active: ActiveTurn = { turnId, abort, turn }
  activeTurns.set(key, active)

  try {
    await store.mutate((current) => ({
      next: { ...current, updatedAt: now, sessionRef: current.sessionRef ?? ref, turns: [...current.turns, turn] },
      result: undefined,
    }))
  } catch (error) {
    activeTurns.delete(key)
    throw error
  }
  broadcast(key, { type: 'turn', turn: structuredClone(turn) })

  const profile = graphNode?.role ? deps.profiles[graphNode.role] : undefined
  const providerConfig = inv?.provider ? stores.config.providers?.[inv.provider] : undefined
  const provider = inv?.provider && providerConfig ? { id: inv.provider, ...providerConfig } : undefined
  const basePrompt = useResume
    ? cleanText
    : buildContextPrompt(graphNode?.title ?? nodeId, nodeId, graphNode?.role, node, events, existingRecord?.turns ?? [], cleanText)
  const prompt = appendImagePathsToPrompt(basePrompt, harnessImages)

  const env: Record<string, string> = {
    MESHONAL_RUN_ID: state.runId,
    MESHONAL_NODE_ID: nodeId,
    MESHONAL_NODE: nodeId,
    ...(graphNode?.role ? { MESHONAL_ROLE: graphNode.role } : {}),
    ...(ref?.deviceId ? { MESHONAL_SESSION_DEVICE: ref.deviceId } : {}),
  }
  const redactEvent = <T>(v: T): T => redactValue(v, createRedactor(collectSecrets({ prompt: '', cwd, env }, stores.config.providers)))
  const toolStarts = new Map<string, number>()

  const onEvent = (raw: HarnessEvent): void => {
    const event = redactEvent(raw)
    const t = active.turn
    if (event.type === 'started') {
      if (event.sessionId) t.sessionId = event.sessionId
      if (event.model) t.model = event.model
      if (event.deviceId) t.deviceId = event.deviceId
    } else if (event.type === 'message') {
      const norm = normalizeHarnessMessage(event.role, event.text, 'agent')
      if (norm.kind === 'reply' && norm.text) {
        if (!t.reply) t.reply = norm.text
        else if (!t.reply.endsWith(norm.text)) t.reply = `${t.reply}\n\n${norm.text}`
      } else if ((norm.kind === 'thought' || norm.kind === 'system') && norm.text) {
        const next = t.thinking ? `${t.thinking}\n${norm.text}` : norm.text
        t.thinking = next.length > THINKING_LIMIT ? next.slice(-THINKING_LIMIT) : next
      }
    } else if (event.type === 'tool_call') {
      const id = event.callId ?? `tool-${t.tools.length + 1}`
      const existing = event.callId ? t.tools.find(item => item.id === event.callId) : undefined
      if (event.phase === 'start' || (!existing && event.ok === undefined)) {
        toolStarts.set(id, Date.now())
        if (!existing) t.tools.push({ id, tool: event.tool, input: event.input })
      } else {
        const start = toolStarts.get(id)
        const ms = event.durationMs ?? (start !== undefined ? Date.now() - start : undefined)
        toolStarts.delete(id)
        if (existing) {
          if (event.output !== undefined) existing.output = event.output
          if (event.ok !== undefined) existing.ok = event.ok
          if (ms !== undefined) existing.ms = ms
        } else {
          t.tools.push({ id, tool: event.tool, input: event.input, output: event.output, ok: event.ok, ms })
        }
      }
    } else if (event.type === 'usage') {
      t.usage = addUsage(t.usage, event.usage)
    }
    broadcast(key, { type: 'turn', turn: structuredClone(t) })
  }

  void (async () => {
    let route: Awaited<ReturnType<NonNullable<EngineDeps['bridge']>['open']>> | undefined
    let recorder: ReplayRecorder | undefined
    let status: NodeFollowupTurn['status'] = 'error'
    try {
      const request: HarnessRequest = {
        prompt,
        ...(harnessImages.length ? { images: harnessImages } : {}),
        cwd,
        ...(turn.model ? { model: turn.model } : {}),
        ...(inv?.effort.resolved ? { effort: inv.effort.resolved as Effort } : {}),
        ...(provider ? { provider } : {}),
        ...(useResume && ref?.sessionId ? { sessionId: ref.sessionId } : {}),
        ...(profile?.instructions && !useResume ? { systemAppend: profile.instructions } : {}),
        readOnly: input.mode === 'readonly',
        tools: input.mode === 'readonly'
          ? { writeScope: [], allowBash: false }
          : { writeScope: profile?.writeScope?.length ? profile.writeScope : ['**'], allowBash: profile?.allowBash ?? true },
        timeoutMs: input.mode === 'workspace' ? WORKSPACE_TURN_TIMEOUT_MS : READONLY_TURN_TIMEOUT_MS,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(input.mode === 'workspace' ? WORKSPACE_TURN_TIMEOUT_MS : READONLY_TURN_TIMEOUT_MS)]),
        env,
      }
      if (inv?.pairing?.mode === 'bridge' && provider && deps.bridge && inv.pairing.protocol) {
        route = await deps.bridge.open(provider, inv.pairing.protocol, { model: request.model, effort: request.effort, signal: request.signal, privacy: stores.config.bridge?.privacy })
        request.provider = route.provider
        Object.assign(env, route.env)
      }
      recorder = new ReplayRecorder({ invocationId: turnId, role: '节点追问', harness: harness.id, model: turn.model },
        collectSecrets(request, stores.config.providers))
      const observed = recorder
      // 有人在等回话：不排队，但占一个名额，后面的节点让路
      const result = redactEvent(await dispatchQueue(stores.meshonalDir).interactive(
        { title: `${graphNode?.title ?? nodeId} · 续聊`, role: graphNode?.role, runId: state.runId, nodeId }, harness.id,
        () => observed.observe(() => harness.run(request, onEvent))))
      if (!abort.signal.aborted && !remote) await recordConversation(stores.meshonalDir, { selector: { harness: harness.id, model: turn.model }, ms: Date.now() - Date.parse(now), error: result.ok ? undefined : result.error ?? '执行器未能完成本轮回复' })
      if (abort.signal.aborted) {
        status = 'stopped'
        active.turn.error = '已停止本轮回复'
      } else if (!result.ok) {
        status = 'error'
        active.turn.error = result.error || '执行器未能完成本轮回复'
      } else {
        status = 'done'
      }
      if (result.finalText && !active.turn.reply) active.turn.reply = result.finalText
      if (result.sessionId) active.turn.sessionId = result.sessionId
      if (result.usage && !active.turn.usage) active.turn.usage = result.usage
    } catch (error) {
      if (abort.signal.aborted) {
        status = 'stopped'
        active.turn.error = '已停止本轮回复'
      } else {
        status = 'error'
        active.turn.error = store.redact(error instanceof Error ? error.message : String(error))
      }
    } finally {
      try { await route?.close() } catch { /* 清理桥接失败不覆盖主结果 */ }
      // 仅在快照和追问记录落盘后发布终态，避免此时点回放读到尚未完成的轮次。
      const finalTurn: NodeFollowupTurn = { ...structuredClone(active.turn), status, endedAt: new Date().toISOString() }
      if (recorder) {
        try {
          if (!recorder.context.steps.length) {
            const step = recorder.begin({ model: finalTurn.model ?? '', messages: [
              ...(profile?.instructions && !useResume ? [{ role: 'system' as const, content: profile.instructions }] : []),
              { role: 'user', content: prompt },
            ] }, 'agent', now)
            step.warning = useResume ? '续接的设备会话只记录了增量提问，内部历史不可见' : '只记录了发送至执行器的追问上下文'
            recorder.finish(step, { role: 'assistant', content: finalTurn.reply }, finalTurn.usage, finalTurn.error, Date.parse(finalTurn.endedAt!) - Date.parse(now))
          }
          if (harnessImages.length) for (const step of recorder.context.steps) {
            step.incomplete = true
            step.warning = '此轮包含图片，快照只保留文字，不能重放图像输入'
          }
          await saveInvocationContext(stores.meshonalDir, state.runId, turnId, recorder.context)
        } catch { process.stderr.write('节点追问快照未保存，仍可查看追问正文\n') }
      }
      try {
        await store.mutate((current) => {
          const nextSessionRef = finalTurn.sessionId && !finalTurn.sessionId.includes('[REDACTED]')
            ? { harness: finalTurn.harness, sessionId: finalTurn.sessionId, ...(finalTurn.deviceId ? { deviceId: finalTurn.deviceId } : {}) }
            : current.sessionRef
          const turns = current.turns.map(item => item.id === finalTurn.id ? finalTurn : item)
          if (!turns.some(item => item.id === finalTurn.id)) turns.push(finalTurn)
          return { next: { ...current, updatedAt: finalTurn.endedAt!, sessionRef: nextSessionRef, turns }, result: undefined }
        })
      } catch { /* 落盘失败仍需通知前端结束状态 */ }
      activeTurns.delete(key)
      broadcast(key, { type: 'turn', turn: finalTurn })
      broadcast(key, { type: 'done', turnId: finalTurn.id, status: finalTurn.status })
    }
  })()

  return { turn: structuredClone(turn) }
}

export function stopNodeFollowup(stores: ProjectStores, runId: string, nodeId: string, turnId: string): { stopped: boolean } {
  const active = activeTurns.get(keyOf(stores, runId, nodeId))
  if (!active || active.turnId !== turnId) return { stopped: false }
  active.abort.abort(new Error('用户已停止本轮回复'))
  return { stopped: true }
}

export async function readNodeFollowupImage(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  turnId: string,
  imageId: string,
): Promise<{ mediaType: NodeFollowupImageMediaType; bytes: Buffer; name: string }> {
  const state = await run(stores, runId)
  if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
  const active = activeTurns.get(keyOf(stores, state.runId, nodeId))
  const record = await nodeFollowupStore(stores, state.runId, nodeId).read()
  const turn = (active && active.turnId === turnId ? active.turn : undefined)
    ?? record?.turns.find(item => item.id === turnId)
  const image = turn?.images?.find(item => item.id === imageId)
  if (!image?.file || !/^[A-Za-z0-9._-]+$/.test(image.file)) throw new HttpError(404, '图片附件不存在')
  const fullPath = join(nodeFollowupAttachmentsDir(stores, state.runId), image.file)
  await assertNoSymlinks(stores.meshonalDir, fullPath)
  try {
    const bytes = await readFile(fullPath)
    return { mediaType: image.mediaType, bytes, name: image.name }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, '图片附件已不存在')
    throw error
  }
}

export async function streamNodeSession(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  response: ServerResponse,
  connections: Set<() => void>,
  resolveRuntime?: RuntimeResolver,
): Promise<void> {
  if (response.destroyed) return
  const thread = await getNodeSessionThread(stores, runId, nodeId, resolveRuntime)
  if (response.destroyed) return
  const key = keyOf(stores, runId, nodeId)
  let closed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let unsubscribe = () => {}
  const send = (event: NodeFollowupStreamEvent) => {
    if (closed || response.destroyed) return
    response.write(`data: ${JSON.stringify(event, sanitizeJsonReplacer)}\n\n`)
  }
  const cleanup = () => {
    if (closed) return
    closed = true
    clearInterval(timer)
    unsubscribe()
    connections.delete(close)
  }
  const close = () => { cleanup(); response.end() }
  response.once('close', cleanup)
  response.once('error', cleanup)
  connections.add(close)
  unsubscribe = subscribeNode(key, send)
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
  response.flushHeaders()
  send({ type: 'snapshot', thread })
  timer = setInterval(() => { if (!closed && !response.destroyed) response.write(': keep-alive\n\n') }, 15_000)
  timer.unref()
}
