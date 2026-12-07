import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import type { AgentQuota, DeviceAgentCapability, DeviceDir, DeviceSetupDirective, Effort, HarnessEvent, ProjectStores, Usage } from '@meshonal/core'
import { HttpError, safeId } from './http.js'
import type { LinkBundleMeta } from './link-bundle.js'
import { clearDeviceSetup, takePendingSetupDirective } from './team-setup.js'
import { checkTeamPath, missingFile, storagePath, teamFileLock, writeTeamJson } from './team-storage.js'

export const TEAM_LEASE_MS = 30_000
export const TEAM_RESULT_BYTES = 16 * 1024
export const TEAM_FINAL_TEXT_BYTES = 256 * 1024
export const TEAM_DIFF_BYTES = 256 * 1024
export const TEAM_ARTIFACTS_BYTES = 512 * 1024
export const TEAM_INPUTS_BYTES = 256 * 1024
const LOST = 'Worker 租约过期；未自动重试，请检查工作目录后再派发。'
const RETIRED = 'Worker 登记已撤销或更换；未自动重试，请检查工作目录后再派发。'

export interface TeamJobFile { path: string; content: string }

/** 一个作业队列：空间（ProjectStores），或某个账号自己的设备（docs/design/46 §5，见 account-devices.ts）。 */
export type TeamHubScope = Pick<ProjectStores, 'meshonalDir'> & { config: Pick<ProjectStores['config'], 'members'> }

export interface NewTeamJob {
  id: string
  nodeId: string
  harness: string
  prompt: string
  actorId: string
  /** 仅由已授权的人类派发入口设置，不接受请求体声明。 */
  personalActor?: boolean
  model?: string
  effort?: Effort
  sessionId?: string
  systemAppend?: string
  readOnly?: boolean
  workspace?: 'shared' | 'worktree'
  inputs?: TeamJobFile[]
  expectedOutputs?: string[]
  baseCommit?: string
  timeoutMs?: number
  /** 账号设备上的目录（DeviceDir.id）；设备自己把 id 解析成路径。 */
  dir?: string
  /** 设备会话的键：worktree 模式下同一会话的各轮复用同一个 worktree。 */
  sessionKey?: string
}

export interface TeamJobOutcome {
  status: 'succeeded' | 'failed'
  result: string
  finalText?: string
  sessionId?: string
  usage?: Usage
  structured?: unknown
  artifacts?: TeamJobFile[]
  gitDiff?: string
  changedFiles?: string[]
}

export interface TeamJobView {
  id: string
  nodeId: string
  harness: string
  status: 'queued' | 'running' | TeamJobOutcome['status']
  result?: string
  model?: string
  workspace?: 'shared' | 'worktree'
  finalText?: string
  sessionId?: string
  usage?: Usage
  structured?: unknown
  artifacts?: TeamJobFile[]
  gitDiff?: string
  changedFiles?: string[]
  eventsCount?: number
}

export interface TeamNodeView {
  id: string
  ownerId?: string
  harness: string
  online: boolean
  platform?: 'mac' | 'linux'
  tags?: string[]
  transport?: 'cli' | 'acp' | 'custom'
  models?: string[]
  maxConcurrency?: number
  activeCount?: number
  workspaceModes?: Array<'shared' | 'worktree'>
}

export interface LinkUpdateDirective {
  buildId: string
  sha256: string
  bytes: number
}

export interface PollMetadata {
  agents?: DeviceAgentCapability[]
  tags?: string[]
  platform?: 'mac' | 'linux'
  maxConcurrency?: number
  workspaceModes?: Array<'shared' | 'worktree'>
  activeJobIds?: string[]
  linkVersion?: string
  canSelfUpdate?: boolean
  managedService?: boolean
  quota?: AgentQuota[]
  dirs?: DeviceDir[]
}

interface PendingUpdate {
  buildId: string
  requestedAt: string
  requestedBy: string
}

interface Claim { id: string; session: string; expiresAt: number }
interface AdmissionIdentity { harness: string; generation?: string }
interface Job extends TeamJobView, NewTeamJob { claim?: Claim; generation?: string }
interface Worker extends WorkerIdentity {
  seenAt: number
  poll: number
  jobId?: string
  activeJobIds?: string[]
  agents?: DeviceAgentCapability[]
  tags?: string[]
  platform?: 'mac' | 'linux'
  maxConcurrency?: number
  workspaceModes?: Array<'shared' | 'worktree'>
  linkVersion?: string
  canSelfUpdate?: boolean
  managedService?: boolean
  quota?: AgentQuota[]
  dirs?: DeviceDir[]
  pendingUpdate?: PendingUpdate
  updateState?: 'idle' | 'pending' | 'failed'
  updateError?: string
}
interface State { version: 1; nodes: Worker[]; jobs: Job[] }
/** account：账号级设备（docs/design/46 §5），机主自己用，可以直接在目录里做，不强制 worktree。 */
export interface WorkerIdentity extends AdmissionIdentity { id: string; session: string; ownerId?: string; account?: boolean }
interface Assignment {
  id: string
  claimId: string
  prompt: string
  harness?: string
  model?: string
  effort?: Effort
  sessionId?: string
  systemAppend?: string
  readOnly?: boolean
  workspace?: 'shared' | 'worktree'
  inputs?: TeamJobFile[]
  expectedOutputs?: string[]
  baseCommit?: string
  timeoutMs?: number
  dir?: string
  sessionKey?: string
}

const eventSubscribers = new Map<string, Set<(event: HarnessEvent) => void>>()
const settledSubscribers = new Map<string, Set<(job: TeamJobView) => void>>()
const subKey = (file: string, jobId: string) => `${file}\0${jobId}`

export function subscribeTeamJobEvents(stores: TeamHubScope, jobId: string, listener: (event: HarnessEvent) => void): () => void {
  const key = subKey(workFile(stores), jobId)
  let set = eventSubscribers.get(key)
  if (!set) { set = new Set(); eventSubscribers.set(key, set) }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set?.size === 0) eventSubscribers.delete(key)
  }
}

export function subscribeTeamJobSettled(stores: TeamHubScope, jobId: string, listener: (job: TeamJobView) => void): () => void {
  const key = subKey(workFile(stores), jobId)
  let set = settledSubscribers.get(key)
  if (!set) { set = new Set(); settledSubscribers.set(key, set) }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set?.size === 0) settledSubscribers.delete(key)
  }
}

function notifySettled(file: string, job: TeamJobView): void {
  const set = settledSubscribers.get(subKey(file, job.id))
  if (!set) return
  for (const listener of [...set]) {
    try { listener(job) } catch {}
  }
}

function online(node: Worker, now: number): boolean { return now - node.seenAt < TEAM_LEASE_MS }
const sameAdmission = (left: AdmissionIdentity, right: AdmissionIdentity) =>
  left.generation === right.generation && (left.harness === right.harness || left.harness === 'auto' || right.harness === 'auto')
const workFile = (stores: TeamHubScope) => storagePath(join(stores.meshonalDir, 'runs', '.team-hub', 'state.json'))

function jobView(job: Job): TeamJobView {
  return {
    id: job.id,
    nodeId: job.nodeId,
    harness: job.harness,
    status: job.status,
    ...(job.result === undefined ? {} : { result: job.result }),
    ...(job.model === undefined ? {} : { model: job.model }),
    ...(job.workspace === undefined ? {} : { workspace: job.workspace }),
    ...(job.finalText === undefined ? {} : { finalText: job.finalText }),
    ...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
    ...(job.usage === undefined ? {} : { usage: job.usage }),
    ...(job.structured === undefined ? {} : { structured: job.structured }),
    ...(job.artifacts === undefined ? {} : { artifacts: job.artifacts }),
    ...(job.gitDiff === undefined ? {} : { gitDiff: job.gitDiff }),
    ...(job.changedFiles === undefined ? {} : { changedFiles: job.changedFiles }),
    ...(job.eventsCount === undefined ? {} : { eventsCount: job.eventsCount }),
  }
}

function nodeSupportsHarness(node: Worker, harness: string): boolean {
  if (node.ownerId || node.agents?.length) return !!node.agents?.some(agent => agent.available && agent.harness === harness)
  return node.harness === harness || node.harness === 'auto'
}

function jobToAssignment(job: Job, worker: WorkerIdentity): Assignment {
  const hasExtended = worker.harness === 'auto'
    || job.model !== undefined
    || job.effort !== undefined
    || job.sessionId !== undefined
    || job.systemAppend !== undefined
    || job.readOnly !== undefined
    || job.workspace !== undefined
    || job.inputs !== undefined
    || job.expectedOutputs !== undefined
    || job.timeoutMs !== undefined
    || job.baseCommit !== undefined
    || job.dir !== undefined
    || job.sessionKey !== undefined
  if (!hasExtended) return { id: job.id, claimId: job.claim!.id, prompt: job.prompt }
  return {
    id: job.id,
    claimId: job.claim!.id,
    prompt: job.prompt,
    harness: job.harness,
    ...(job.model === undefined ? {} : { model: job.model }),
    ...(job.effort === undefined ? {} : { effort: job.effort }),
    ...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
    ...(job.systemAppend === undefined ? {} : { systemAppend: job.systemAppend }),
    ...(job.readOnly === undefined ? {} : { readOnly: job.readOnly }),
    ...(job.workspace === undefined ? {} : { workspace: job.workspace }),
    ...(job.inputs === undefined ? {} : { inputs: job.inputs }),
    ...(job.expectedOutputs === undefined ? {} : { expectedOutputs: job.expectedOutputs }),
    ...(job.timeoutMs === undefined ? {} : { timeoutMs: job.timeoutMs }),
    ...(job.baseCommit === undefined ? {} : { baseCommit: job.baseCommit }),
    ...(job.dir === undefined ? {} : { dir: job.dir }),
    ...(job.sessionKey === undefined ? {} : { sessionKey: job.sessionKey }),
  }
}

async function readState(path: string): Promise<State> {
  await checkTeamPath(path)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (!missingFile(error)) throw error })
  if (!file) return { version: 1, nodes: [], jobs: [] }
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink > 1) throw new Error('Team Hub 存储必须是普通文件')
    const state: State = JSON.parse(await file.readFile('utf8'))
    if (state.version !== 1 || !Array.isArray(state.nodes) || !Array.isArray(state.jobs)) throw new Error('Team Hub 存储格式不合法')
    return state
  } finally { await file.close() }
}

async function access<T>(stores: TeamHubScope, write: boolean, fn: (state: State, now: number) => T, writeIf?: (result: T) => boolean): Promise<T> {
  const file = workFile(stores)
  const settled: TeamJobView[] = []
  const output = await teamFileLock(file, async () => {
    const state = await readState(file)
    const save = async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeTeamJson(file, state)
    }
    const now = Date.now()
    let expired = false
    for (const job of state.jobs) if (job.status === 'running' && job.claim!.expiresAt <= now) {
      job.status = 'failed'
      job.result = LOST
      delete job.claim
      expired = true
      settled.push(jobView(job))
    }
    if (expired) await save()
    const result = fn(state, now)
    if (write || writeIf?.(result)) await save()
    return result
  })
  for (const job of settled) notifySettled(file, job)
  return output
}

export async function teamPresence(stores: TeamHubScope) {
  const state = await readState(workFile(stores))
  const now = Date.now()
  const running = state.jobs.filter(job => job.status === 'running' && job.claim!.expiresAt > now)
  const runningById = new Map(running.map(job => [job.id, job]))
  return new Map(state.nodes.map(node => {
    const nodeRunning = running.filter(job => job.nodeId === node.id && sameAdmission(job, node) && job.claim!.session === node.session)
    const job = node.jobId && runningById.get(node.jobId)
    const activeJobs = nodeRunning.map(item => ({ id: item.id, harness: item.harness }))
    return [node.id, {
      harness: node.harness,
      generation: node.generation,
      ownerId: node.ownerId,
      seenAt: node.seenAt,
      online: online(node, now),
      jobId: job && job.nodeId === node.id && sameAdmission(job, node) && job.claim!.session === node.session ? job.id : activeJobs[0]?.id,
      ...(node.agents?.length ? { agents: node.agents } : {}),
      ...(node.tags?.length ? { tags: node.tags } : {}),
      ...(node.platform ? { platform: node.platform } : {}),
      ...(node.maxConcurrency !== undefined ? { maxConcurrency: node.maxConcurrency } : {}),
      ...(node.workspaceModes?.length ? { workspaceModes: node.workspaceModes } : {}),
      ...(activeJobs.length ? { activeJobs } : {}),
      ...(node.linkVersion ? { linkVersion: node.linkVersion } : {}),
      ...(node.canSelfUpdate !== undefined ? { canSelfUpdate: node.canSelfUpdate } : {}),
      ...(node.managedService !== undefined ? { managedService: node.managedService } : {}),
      ...(node.quota?.length ? { quota: node.quota } : {}),
      ...(node.dirs?.length ? { dirs: node.dirs } : {}),
      ...(node.pendingUpdate ? { pendingUpdate: node.pendingUpdate } : {}),
      ...(node.updateState ? { updateState: node.updateState } : {}),
      ...(node.updateError ? { updateError: node.updateError } : {}),
    }]
  }))
}

function retireJobs(state: State, nodeId: string, keep?: AdmissionIdentity): boolean {
  let changed = false
  for (const job of state.jobs) {
    if (job.nodeId !== nodeId || (keep && sameAdmission(job, keep)) || (job.status !== 'queued' && job.status !== 'running')) continue
    job.status = 'failed'
    job.result = RETIRED
    delete job.claim
    changed = true
  }
  return changed
}

export async function forgetTeamDevice(stores: TeamHubScope, nodeId: string): Promise<void> {
  clearDeviceSetup(stores, nodeId)
  await access(stores, false, state => {
    const index = state.nodes.findIndex(node => node.id === nodeId)
    if (index !== -1) state.nodes.splice(index, 1)
    return retireJobs(state, nodeId) || index !== -1
  }, changed => changed)
}

/** 设备上报 setup-report 带回最新能力快照时，立即刷新节点 agents 列表。 */
export function updateTeamNodeAgents(
  stores: TeamHubScope,
  worker: WorkerIdentity,
  agents: DeviceAgentCapability[],
): Promise<void> {
  return access(stores, true, (state, now) => {
    const node = state.nodes.find(item => item.id === worker.id && sameAdmission(item, worker))
    if (!node) return
    node.seenAt = now
    node.agents = agents
  })
}

export function teamNodes(stores: TeamHubScope, personalActorId?: string): Promise<TeamNodeView[]> {
  return access(stores, false, (state, now) => {
    const activeByNode = new Map<string, number>()
    for (const job of state.jobs) {
      if (job.status === 'queued' || job.status === 'running') activeByNode.set(job.nodeId, (activeByNode.get(job.nodeId) ?? 0) + 1)
    }
    const list: TeamNodeView[] = []
    for (const node of state.nodes) {
      const isOnline = online(node, now)
      if (node.ownerId && (node.ownerId !== personalActorId || !node.agents?.length)) continue
      if (node.agents?.length) {
        const available = node.agents.filter(agent => agent.available)
        for (const agent of available) {
          list.push({
            id: node.id,
            ...(node.ownerId ? { ownerId: node.ownerId } : {}),
            harness: agent.harness,
            online: isOnline,
            ...(node.platform ? { platform: node.platform } : {}),
            ...(node.tags?.length ? { tags: node.tags } : {}),
            ...(agent.transport ? { transport: agent.transport } : {}),
            ...(agent.models?.length ? { models: agent.models } : {}),
            ...(node.maxConcurrency !== undefined ? { maxConcurrency: node.maxConcurrency } : {}),
            activeCount: activeByNode.get(node.id) ?? 0,
            ...(node.workspaceModes?.length ? { workspaceModes: node.workspaceModes } : {}),
          })
        }
        continue
      }
      // 旧版单 harness 节点保持极简结构，不附加多余字段。
      const hasMeta = !!(node.platform || node.tags?.length || node.maxConcurrency !== undefined || node.workspaceModes?.length)
      list.push(hasMeta ? {
        id: node.id,
        harness: node.harness,
        online: isOnline,
        ...(node.platform ? { platform: node.platform } : {}),
        ...(node.tags?.length ? { tags: node.tags } : {}),
        ...(node.maxConcurrency !== undefined ? { maxConcurrency: node.maxConcurrency } : {}),
        activeCount: activeByNode.get(node.id) ?? 0,
        ...(node.workspaceModes?.length ? { workspaceModes: node.workspaceModes } : {}),
      } : { id: node.id, harness: node.harness, online: isOnline })
    }
    return list
  })
}

export function teamJobs(stores: TeamHubScope, personalActorId?: string): Promise<TeamJobView[]> {
  return access(stores, false, state => state.jobs.filter(job => !job.personalActor || job.actorId === personalActorId).map(jobView))
}

export interface NodeMatchCriteria {
  harness: string
  nodeId?: string
  platform?: 'mac' | 'linux'
  tags?: string[]
  workspace?: 'shared' | 'worktree'
  personalActorId?: string
}

export async function selectBestTeamNode(stores: TeamHubScope, criteria: NodeMatchCriteria, extraTagsByNode?: Map<string, { platform?: 'mac' | 'linux'; tags?: string[] }>): Promise<TeamNodeView | undefined> {
  const [nodes, jobs, presence] = await Promise.all([teamNodes(stores, criteria.personalActorId), teamJobs(stores, criteria.personalActorId), teamPresence(stores)])
  const activeCount = new Map<string, number>()
  for (const job of jobs) {
    if (job.status === 'queued' || job.status === 'running') activeCount.set(job.nodeId, (activeCount.get(job.nodeId) ?? 0) + 1)
  }
  const candidates = nodes.filter(node => {
    if (!node.online || node.harness !== criteria.harness) return false
    const current = presence.get(node.id)
    if (current?.ownerId && current.ownerId !== criteria.personalActorId) return false
    if (current?.pendingUpdate) return false
    if (criteria.nodeId !== undefined && node.id !== criteria.nodeId) return false
    const admissionMeta = extraTagsByNode?.get(node.id)
    const platform = node.platform ?? admissionMeta?.platform
    if (criteria.platform && platform !== criteria.platform) return false
    if (criteria.tags?.length) {
      const merged = new Set([...(node.tags ?? []), ...(admissionMeta?.tags ?? [])])
      if (criteria.tags.some(tag => !merged.has(tag))) return false
    }
    if (criteria.workspace === 'worktree' && !node.workspaceModes?.includes('worktree')) return false
    return true
  })
  const quotaPenalty = (nodeId: string, harness: string): number => {
    const quotas = presence.get(nodeId)?.quota
    const matched = quotas?.find(item => item.harness === harness && item.status === 'ok')
    const mins = matched?.pools?.flatMap(pool => pool.windows.map(win => win.remainingPct)) ?? []
    if (!mins.length) return 0
    const lowest = Math.min(...mins)
    return lowest <= 10 ? 100 - lowest : 0
  }
  return candidates.sort((left, right) => {
    const leftPenalty = quotaPenalty(left.id, criteria.harness)
    const rightPenalty = quotaPenalty(right.id, criteria.harness)
    if (leftPenalty !== rightPenalty) return leftPenalty - rightPenalty
    const leftLoad = (activeCount.get(left.id) ?? 0) / (left.maxConcurrency ?? 1)
    const rightLoad = (activeCount.get(right.id) ?? 0) / (right.maxConcurrency ?? 1)
    return leftLoad - rightLoad
      || (activeCount.get(left.id) ?? 0) - (activeCount.get(right.id) ?? 0)
      || left.id.localeCompare(right.id)
  })[0]
}

export async function enqueueTeamJob(stores: TeamHubScope, input: NewTeamJob): Promise<{ id: string }> {
  const { id, nodeId, harness, prompt, actorId } = input
  teamId(id)
  teamId(nodeId)
  teamId(harness)
  if (!prompt.trim() || Buffer.byteLength(prompt) > 64 * 1024) throw new HttpError(400, '任务 prompt 必须非空且不超过 64 KiB')
  if (!actorId.trim() || Buffer.byteLength(actorId) > 256) throw new HttpError(400, '任务 actorId 不合法')
  if (input.inputs?.length) {
    const total = input.inputs.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0)
    if (total > TEAM_INPUTS_BYTES) throw new HttpError(400, '任务输入文件总大小超过 256 KiB')
  }
  return access(stores, true, (state, now) => {
    const existing = state.jobs.find((job) => job.id === id)
    if (existing) {
      if (existing.nodeId !== nodeId || existing.harness !== harness || existing.prompt !== prompt || existing.actorId !== actorId) {
        throw new HttpError(409, '任务 ID 已用于不同任务')
      }
      return { id }
    }
    const node = state.nodes.find((node) => node.id === nodeId)
    if (!node || !online(node, now) || !nodeSupportsHarness(node, harness)) throw new HttpError(409, 'Worker 离线或 harness 不匹配')
    if (node.ownerId && (!input.personalActor || node.ownerId !== actorId || !stores.config.members?.some(m => m.id === actorId && m.role !== 'viewer'))) {
      throw new HttpError(403, '只能使用本人已获准的个人设备')
    }
    if (node.ownerId && !node.account && (input.workspace !== 'worktree' || !node.workspaceModes?.includes('worktree'))) throw new HttpError(409, '个人设备须从支持 Git worktree 的项目目录接入')
    if (node.account) {
      // 目录只认设备自己报上来的；没报目录的旧 Link 只有启动时的项目目录
      const dir = input.dir === undefined ? node.dirs?.[0] : node.dirs?.find(item => item.id === input.dir)
      if (input.dir !== undefined && !dir) throw new HttpError(409, '设备上没有这个目录，请在 Link 启动时用 --dir 加上')
      if (input.workspace === 'worktree' && (dir ? !dir.git : !node.workspaceModes?.includes('worktree'))) throw new HttpError(409, '这个目录不是 Git 仓库，不能用独立 worktree')
    }
    if (node.ownerId && input.model && !node.agents?.some(agent => agent.harness === harness && agent.models?.includes(input.model!))) throw new HttpError(409, '设备未确认支持该模型，请使用 Agent 自带默认模型')
    state.jobs.push({
      id,
      nodeId,
      harness,
      prompt,
      actorId,
      ...(input.personalActor ? { personalActor: true } : {}),
      status: 'queued',
      generation: node.generation,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.systemAppend === undefined ? {} : { systemAppend: input.systemAppend }),
      ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      ...(input.inputs === undefined ? {} : { inputs: input.inputs }),
      ...(input.expectedOutputs === undefined ? {} : { expectedOutputs: input.expectedOutputs }),
      ...(input.baseCommit === undefined ? {} : { baseCommit: input.baseCommit }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.dir === undefined ? {} : { dir: input.dir }),
      ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
    })
    return { id }
  })
}

/** 周期内的 heartbeat / events 会通知执行端停止；已完成的回执保持原样。 */
export async function cancelTeamJob(stores: TeamHubScope, id: string, reason: string, personalActorId?: string): Promise<void> {
  let cancelled: TeamJobView | undefined
  await access(stores, true, state => {
    const job = state.jobs.find(item => item.id === id && (!item.personalActor || item.actorId === personalActorId))
    if (!job) throw new HttpError(404, '作业不存在')
    if (job.status === 'queued' || job.status === 'running') {
      job.status = 'failed'
      job.result = reason
      cancelled = jobView(job)
    }
  })
  if (cancelled) notifySettled(workFile(stores), cancelled)
}

export function teamId(value: string): string {
  if (value.length > 128) throw new HttpError(400, 'Team Hub ID 过长')
  return safeId(value)
}

export function requestTeamNodeUpdate(
  stores: TeamHubScope,
  nodeId: string,
  buildId: string,
  requestedBy: string,
): Promise<{ nodeId: string; status: 'queued' | 'already_latest' | 'offline'; buildId: string }> {
  teamId(nodeId)
  return access(stores, false, (state, now) => {
    const node = state.nodes.find(item => item.id === nodeId)
    if (!node || node.ownerId || !online(node, now)) return { nodeId, status: 'offline' as const, buildId }
    if (node.linkVersion && node.linkVersion === buildId) {
      delete node.pendingUpdate
      node.updateState = 'idle'
      delete node.updateError
      return { nodeId, status: 'already_latest' as const, buildId }
    }
    node.pendingUpdate = { buildId, requestedAt: new Date(now).toISOString(), requestedBy }
    node.updateState = 'pending'
    delete node.updateError
    return { nodeId, status: 'queued' as const, buildId }
  }, result => result.status !== 'offline')
}

export function requestAllTeamNodeUpdates(
  stores: TeamHubScope,
  buildId: string,
  requestedBy: string,
): Promise<{ buildId: string; queued: string[]; skipped: string[] }> {
  return access(stores, true, (state, now) => {
    const queued: string[] = []
    const skipped: string[] = []
    for (const node of state.nodes) {
      if (node.ownerId) continue
      if (!online(node, now) || node.linkVersion === buildId || node.canSelfUpdate === false) {
        skipped.push(node.id)
        continue
      }
      node.pendingUpdate = { buildId, requestedAt: new Date(now).toISOString(), requestedBy }
      node.updateState = 'pending'
      delete node.updateError
      queued.push(node.id)
    }
    return { buildId, queued, skipped }
  })
}

export function ackTeamNodeUpdate(
  stores: TeamHubScope,
  worker: WorkerIdentity,
  buildId: string,
  ok: boolean,
  error?: string,
): Promise<{ ok: true }> {
  return access(stores, true, (state, now) => {
    const node = state.nodes.find(item => item.id === worker.id && sameAdmission(item, worker))
    if (!node) return { ok: true as const }
    node.seenAt = now
    if (node.pendingUpdate?.buildId === buildId) delete node.pendingUpdate
    if (ok) {
      node.linkVersion = buildId
      node.updateState = 'idle'
      delete node.updateError
    } else {
      node.updateState = 'failed'
      node.updateError = error?.slice(0, 400) ?? '远端节点升级失败'
    }
    return { ok: true as const }
  })
}

export function pollTeamJob(
  stores: TeamHubScope,
  worker: WorkerIdentity,
  poll: number,
  meta?: PollMetadata,
  bundleMeta?: LinkBundleMeta,
): Promise<{ job: Assignment | null; update?: LinkUpdateDirective; setup?: DeviceSetupDirective }> {
  return access(stores, true, (state, now) => {
    const node = state.nodes.find((node) => node.id === worker.id)
    const admitted = node && sameAdmission(node, worker) ? node : undefined
    const same = admitted?.session === worker.session ? admitted : undefined
    if (admitted && online(admitted, now) && !same) throw new HttpError(409, '此 Worker 节点已有活跃进程')
    const maxSlots = Math.max(1, Math.min(16, meta?.maxConcurrency ?? node?.maxConcurrency ?? 1))
    if (same && poll === same.poll) {
      const job = state.jobs.find((job) => job.id === same.jobId && job.status === 'running' && sameAdmission(job, worker) && job.claim!.session === worker.session)
      same.seenAt = now
      return { job: job ? jobToAssignment(job, worker) : null }
    }
    if (poll !== (same?.poll ?? 0) + 1) throw new HttpError(409, 'Worker 轮询序号不合法')
    retireJobs(state, worker.id, worker)
    const runningOnNode = state.jobs.filter((job) => job.nodeId === worker.id && job.status === 'running')
    if (maxSlots === 1 && runningOnNode.length > 0) throw new HttpError(409, '上一个任务尚未结束')
    const nextLinkVersion = meta?.linkVersion ?? same?.linkVersion
    let pendingUpdate = admitted?.pendingUpdate
    let updateState = admitted?.updateState
    let updateError = admitted?.updateError
    if (pendingUpdate && nextLinkVersion === pendingUpdate.buildId) {
      pendingUpdate = undefined
      updateState = 'idle'
      updateError = undefined
    }
    const updated: Worker = {
      ...worker,
      generation: worker.generation,
      seenAt: now,
      poll,
      agents: meta?.agents ?? same?.agents,
      tags: meta?.tags ?? same?.tags,
      platform: meta?.platform ?? same?.platform,
      maxConcurrency: meta?.maxConcurrency ?? same?.maxConcurrency,
      workspaceModes: meta?.workspaceModes ?? same?.workspaceModes,
      linkVersion: nextLinkVersion,
      canSelfUpdate: meta?.canSelfUpdate ?? same?.canSelfUpdate,
      managedService: meta?.managedService ?? same?.managedService,
      quota: meta?.quota ?? same?.quota,
      dirs: meta?.dirs ?? same?.dirs,
      pendingUpdate,
      updateState,
      updateError,
      activeJobIds: runningOnNode.map(item => item.id),
    }
    const updateDirective: LinkUpdateDirective | undefined = pendingUpdate && bundleMeta && pendingUpdate.buildId === bundleMeta.buildId
      ? { buildId: bundleMeta.buildId, sha256: bundleMeta.sha256, bytes: bundleMeta.bytes }
      : undefined
    const availableSet = updated.agents?.length || worker.ownerId
      ? new Set(updated.agents?.filter(agent => agent.available).map(agent => agent.harness))
      : undefined
    // 有待执行升级指令时排空节点，不再下发新作业，待在跑任务结束后无缝升级。
    const canTakeMore = !updateDirective && runningOnNode.length < maxSlots
    const job = canTakeMore
      ? state.jobs.find((candidate) =>
        candidate.nodeId === worker.id
        && sameAdmission(candidate, worker)
        && candidate.status === 'queued'
        && (!worker.ownerId || (candidate.personalActor && candidate.actorId === worker.ownerId))
        && (!availableSet || availableSet.has(candidate.harness)))
      : undefined
    updated.jobId = job?.id
    if (job) updated.activeJobIds = [...(updated.activeJobIds ?? []), job.id]
    if (node) Object.assign(node, updated)
    else state.nodes.push(updated)
    const setupDirective = takePendingSetupDirective(stores, worker.id)
    if (!job) {
      return {
        job: null,
        ...(updateDirective ? { update: updateDirective } : {}),
        ...(setupDirective ? { setup: setupDirective } : {}),
      }
    }
    const claimId = randomUUID()
    job.status = 'running'
    job.claim = { id: claimId, session: worker.session, expiresAt: now + TEAM_LEASE_MS }
    return {
      job: jobToAssignment(job, worker),
      ...(setupDirective ? { setup: setupDirective } : {}),
    }
  })
}

export async function appendTeamJobEvents(
  stores: TeamHubScope,
  worker: WorkerIdentity,
  id: string,
  claimId: string,
  events: HarnessEvent[],
): Promise<{ ok: true; cancelled: boolean }> {
  const file = workFile(stores)
  const result = await access(stores, true, (state, now) => {
    const job = state.jobs.find((item) => item.id === id && item.nodeId === worker.id && sameAdmission(item, worker))
    if (!job?.claim || job.claim.id !== claimId || job.claim.session !== worker.session) throw new HttpError(409, 'Worker 任务认领不匹配')
    const node = state.nodes.find((item) => item.id === worker.id)
    if (node) node.seenAt = now
    if (job.status !== 'running') return { ok: true as const, cancelled: true }
    job.claim.expiresAt = now + TEAM_LEASE_MS
    job.eventsCount = (job.eventsCount ?? 0) + events.length
    return { ok: true as const, cancelled: false }
  })
  if (!result.cancelled && events.length) {
    const set = eventSubscribers.get(subKey(file, id))
    if (set) {
      for (const event of events) {
        for (const listener of [...set]) {
          try { listener(event) } catch {}
        }
      }
    }
  }
  return result
}

export async function updateTeamClaim(stores: TeamHubScope, worker: WorkerIdentity, id: string, claimId: string, outcome?: TeamJobOutcome): Promise<{ ok: true }> {
  let settled: TeamJobView | undefined
  const result = await access(stores, true, (state, now) => {
    const job = state.jobs.find((job) => job.id === id && job.nodeId === worker.id && sameAdmission(job, worker))
    if (!job?.claim || job.claim.id !== claimId || job.claim.session !== worker.session) throw new HttpError(409, 'Worker 任务认领不匹配')
    if (job.status !== 'running') {
      if (outcome && outcome.status === job.status && outcome.result === job.result) return { ok: true as const }
      throw new HttpError(409, 'Worker 任务认领已结束')
    }
    const node = state.nodes.find((node) => node.id === worker.id)
    if (node) {
      node.seenAt = now
      if (outcome && node.activeJobIds) node.activeJobIds = node.activeJobIds.filter(item => item !== id)
    }
    if (outcome) {
      Object.assign(job, outcome)
      settled = jobView(job)
    } else {
      job.claim.expiresAt = now + TEAM_LEASE_MS
    }
    return { ok: true as const }
  })
  if (settled) notifySettled(workFile(stores), settled)
  return result
}
