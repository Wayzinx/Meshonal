import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { checkHarnessCircuit, coolingNote, formatResetAt, quotaLeft, type AgentQuota, type DeviceAgentCapability, type DeviceDir, type DeviceGrant, type DeviceGrantScope, type DeviceSetupDirective, type Effort, type HarnessEvent, type ProjectStores, type Usage } from '@meshonal/core'
import { HttpError, safeId } from './http.js'
import type { LinkBundleMeta } from './link-bundle.js'
import { canLend, lentHubs } from './team-lending.js'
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
const TAKEN_BACK = '机主收回了借给这个空间的设备，作业已结束。'
/** 作业没做完是因为设备断开或换了登记，和 Agent 干得好不好无关。 */
export const deviceDropped = (result: string | undefined): boolean => result === LOST || result === RETIRED || result === TAKEN_BACK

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
  /** 流水线派来的：借来的设备要机主放开了流水线才能用。 */
  pipeline?: boolean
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
  /** 设备不具备条件，Agent 没有启动：换一台设备再派不会重复执行。 */
  notStarted?: boolean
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
  notStarted?: boolean
  eventsCount?: number
}

export interface TeamNodeView {
  id: string
  displayName?: string
  ownerId?: string
  /** 机主借给这个空间的；作业一律在独立 worktree 里做。 */
  lent?: DeviceGrantScope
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
/** 从借用的空间派来的作业：home 是那个空间自己的队列文件，事件和结果也通知那边的订阅者。 */
interface Lent { spaceId: string; home: string }
interface Job extends TeamJobView, NewTeamJob { claim?: Claim; generation?: string; lent?: Lent }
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
export interface WorkerIdentity extends AdmissionIdentity {
  id: string
  session: string
  ownerId?: string
  /** 账号级设备（docs/design/46 §5），机主自己用，可以直接在目录里做，不强制 worktree。 */
  account?: boolean
  /** 账号级设备当前有效的借出授权。 */
  grants?: DeviceGrant[]
  /** 在 Hub 上登记时填的名字、系统和标签；设备自己也会报系统和标签，两边合起来用。 */
  configured?: { displayName?: string; platform?: 'mac' | 'linux'; tags?: string[] }
}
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

/** 借来的设备上的作业在机主的队列里跑，派它的空间按自己的队列订阅：两边都通知。 */
const audiences = (file: string, job: Pick<Job, 'id' | 'lent'>): string[] => [file, ...(job.lent ? [job.lent.home] : [])].map(path => subKey(path, job.id))

function notifySettled(file: string, job: Job): void {
  const view = jobView(job)
  for (const key of audiences(file, job)) for (const listener of [...settledSubscribers.get(key) ?? []]) {
    try { listener(view) } catch {}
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
    ...(job.notStarted ? { notStarted: true } : {}),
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
  const settled: Job[] = []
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
      settled.push(job)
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

/** 借用作业还在授权范围内。 */
const lentAllowed = (job: Job, grants: DeviceGrant[] | undefined): boolean =>
  !!grants?.some(grant => grant.spaceId === job.lent?.spaceId && grant.agents.includes(job.harness) && (!job.pipeline || grant.scope === 'pipeline'))

/** 续租时重查授权（docs/design/43 第二阶段规则 5）：机主收回了，或已不是空间成员，就地结束。 */
function endIfTakenBack(job: Job, worker: WorkerIdentity): boolean {
  if (!job.lent || !occupied(job) || lentAllowed(job, worker.grants)) return false
  job.status = 'failed'
  job.result = TAKEN_BACK
  return true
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

/** 一台设备此刻的情况；grant 有值表示是机主借来的。 */
interface Device { node: Worker; meshonalDir: string; online: boolean; active: number; grant?: DeviceGrant }

const occupied = (job: Job) => job.status === 'queued' || job.status === 'running'
const nameOf = (node: Worker): string => node.configured?.displayName ?? node.id
const platformOf = (node: Worker) => node.platform ?? node.configured?.platform
const tagsOf = (node: Worker): string[] => [...new Set([...node.tags ?? [], ...node.configured?.tags ?? []])]
/** 能不能开独立 worktree：看设备报上来的目录，有一个是 Git 仓库就行；没报目录的旧 Link 看它启动时的判断。 */
const worktreeReady = ({ node, grant }: Device): boolean => grant ? node.dirs?.some(dir => dir.id === grant.dir && dir.git) === true
  : node.dirs?.some(dir => dir.git) === true || node.workspaceModes?.includes('worktree') === true

async function devicesOf(stores: TeamHubScope, personalActorId?: string): Promise<Device[]> {
  const collect = (hub: TeamHubScope, pick: (node: Worker) => { grant?: DeviceGrant } | undefined) => access(hub, false, (state, now) => state.nodes.flatMap(node => {
    const picked = pick(node)
    return picked ? [{ node, meshonalDir: hub.meshonalDir, online: online(node, now), active: state.jobs.filter(job => job.nodeId === node.id && occupied(job)).length, ...picked }] : []
  }))
  const own = await collect(stores, node => node.ownerId && (node.ownerId !== personalActorId || !node.agents?.length) ? undefined : {})
  const lent = await Promise.all((await lentHubs(stores)).map(({ spaceId, hub, nodeIds }) => collect(hub, node => {
    const grant = nodeIds.includes(node.id) && canLend(stores.config.members, node.ownerId!) && node.grants?.find(item => item.spaceId === spaceId)
    return grant ? { grant } : undefined
  })))
  return [...own, ...lent.flat()]
}

function deviceViews(device: Device): TeamNodeView[] {
  const { node, active, grant } = device
  const displayName = node.configured?.displayName
  const platform = platformOf(node)
  const tags = tagsOf(node)
  const modes = grant ? (worktreeReady(device) ? ['worktree' as const] : [])
    : worktreeReady(device) ? ['shared' as const, 'worktree' as const] : node.workspaceModes
  const base = {
    id: node.id,
    ...(displayName ? { displayName } : {}),
    ...(node.ownerId ? { ownerId: node.ownerId } : {}),
    ...(grant ? { lent: grant.scope } : {}),
  }
  const meta = {
    ...(platform ? { platform } : {}),
    ...(tags.length ? { tags } : {}),
    ...(node.maxConcurrency !== undefined ? { maxConcurrency: node.maxConcurrency } : {}),
    activeCount: active,
    ...(modes?.length ? { workspaceModes: modes } : {}),
  }
  if (node.agents?.length) {
    return node.agents.filter(agent => agent.available && (!grant || grant.agents.includes(agent.harness))).map(agent => ({
      ...base, harness: agent.harness, online: device.online, ...meta,
      ...(agent.transport ? { transport: agent.transport } : {}),
      ...(agent.models?.length ? { models: agent.models } : {}),
    }))
  }
  if (grant) return []
  // 旧版单 harness 节点保持极简结构，不附加多余字段。
  const hasMeta = platform || tags.length || node.maxConcurrency !== undefined || modes?.length
  return [{ ...base, harness: node.harness, online: device.online, ...(hasMeta ? meta : {}) }]
}

export async function teamNodes(stores: TeamHubScope, personalActorId?: string): Promise<TeamNodeView[]> {
  return (await devicesOf(stores, personalActorId)).flatMap(deviceViews)
}

export async function teamJobs(stores: TeamHubScope, personalActorId?: string): Promise<TeamJobView[]> {
  const home = workFile(stores)
  const own = access(stores, false, state => state.jobs.filter(job => !job.lent && (!job.personalActor || job.actorId === personalActorId)).map(jobView))
  const lent = (await lentHubs(stores)).map(({ hub }) => access(hub, false, state => state.jobs.filter(job => job.lent?.home === home).map(jobView)))
  return (await Promise.all([own, ...lent])).flat()
}

/** 每台设备上排着和在跑的作业数；借出去的按空间分开记，机主看得到是谁在用。 */
export function deviceLoad(hub: TeamHubScope): Promise<Map<string, { activeCount: number; lentActive?: Record<string, number> }>> {
  return access(hub, false, state => {
    const load = new Map<string, { activeCount: number; lentActive?: Record<string, number> }>()
    for (const { nodeId, lent } of state.jobs.filter(occupied)) {
      const { activeCount, lentActive } = load.get(nodeId) ?? { activeCount: 0 }
      load.set(nodeId, { activeCount: activeCount + 1, ...(lent ? { lentActive: { ...lentActive, [lent.spaceId]: (lentActive?.[lent.spaceId] ?? 0) + 1 } } : lentActive ? { lentActive } : {}) })
    }
    return load
  })
}

export interface LentDevice {
  id: string
  ownerId: string
  scope: DeviceGrantScope
  displayName: string
  online: boolean
  seenAt: number
  platform?: 'mac' | 'linux'
  dir?: DeviceDir
  agents: DeviceAgentCapability[]
  quota?: AgentQuota[]
  activeCount: number
  maxConcurrency?: number
  linkVersion?: string
}

/** 别人借给这个空间的设备，只露出借出的目录和 Agent。 */
export async function lentDevices(stores: TeamHubScope): Promise<LentDevice[]> {
  return (await devicesOf(stores)).flatMap(({ node, grant, online: isOnline, active }) => {
    if (!grant) return []
    const lentAgent = (item: { harness: string }) => grant.agents.includes(item.harness)
    const dir = node.dirs?.find(item => item.id === grant.dir)
    const platform = platformOf(node)
    return [{
      id: node.id, ownerId: node.ownerId!, scope: grant.scope, displayName: nameOf(node), online: isOnline, seenAt: node.seenAt,
      ...(platform ? { platform } : {}), ...(dir ? { dir } : {}),
      agents: (node.agents ?? []).filter(lentAgent), quota: node.quota?.filter(lentAgent), activeCount: active,
      ...(node.maxConcurrency !== undefined ? { maxConcurrency: node.maxConcurrency } : {}),
      ...(node.linkVersion ? { linkVersion: node.linkVersion } : {}),
    }]
  })
}

export interface NodeMatchCriteria {
  harness: string
  nodeId?: string
  platform?: 'mac' | 'linux'
  tags?: string[]
  workspace?: 'shared' | 'worktree'
  personalActorId?: string
  /** 给流水线节点找：借来的设备得放开了流水线。 */
  pipeline?: boolean
}

export interface TeamNodeMatch extends TeamNodeView {
  /** 为什么排在这个位置，给派活记录用。 */
  why: string
  /** 健康记录和额度按设备记在它自己的队列目录里，借给几个空间都看同一份。 */
  healthDir: string
}
export interface TeamNodeRejection { id: string; name: string; reason: string }

const PLATFORM = { mac: 'Mac', linux: 'Linux' } as const
/** 某台设备上某个 Agent 的健康记录：登录过期、额度用完只冷却这台机器的这个 Agent。 */
export const deviceAgentTarget = (nodeId: string, harness: string) => ({ harness: `${harness}@${nodeId}` })

function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  return minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} 小时前` : `${Math.round(minutes / 1440)} 天前`
}

const quotaOf = (node: Worker, harness: string) => quotaLeft(node.quota?.find(item => item.harness === harness))

/** 单个 Agent 的状态：旧版 Link 只报自己是哪个 harness。 */
function agentProblem(node: Worker, harness: string): string | undefined {
  if (!node.agents?.length) return node.harness === harness ? undefined : node.harness === 'auto' ? '还没报上装了哪些 Agent' : `只接 ${node.harness}`
  const agent = node.agents.find(item => item.harness === harness)
  if (!agent) return `没装 ${harness}`
  return agent.available ? undefined : `${agent.displayName ?? harness} 用不了：${agent.reason ?? '没装或没登录'}`
}

/** 这台设备为什么不能接这件事；能接时返回 undefined。 */
async function unfit(device: Device, criteria: NodeMatchCriteria): Promise<string | undefined> {
  const { node, grant } = device
  const { harness, workspace } = criteria
  if (!device.online) return `离线（${ago(Date.now() - node.seenAt)}在线）`
  if (node.pendingUpdate) return '正在升级 Link，升完再接活'
  if (grant && criteria.pipeline && grant.scope !== 'pipeline') return '机主只借出了单次任务，没有放开流水线'
  if (grant && !grant.agents.includes(harness)) return `机主没有借出 ${harness}`
  const problem = agentProblem(node, harness)
  if (problem) return problem
  if (criteria.platform && platformOf(node) !== criteria.platform) return `不是 ${PLATFORM[criteria.platform]}`
  const missing = criteria.tags?.filter(tag => !tagsOf(node).includes(tag)) ?? []
  if (missing.length) return `没有标签 ${missing.join('、')}`
  if ((workspace === 'worktree' || grant) && !worktreeReady(device)) {
    return grant ? '借出的目录不在了，或不是 Git 仓库' : `没有 Git 仓库目录，不能写代码${node.dirs?.length ? `（现有 ${node.dirs.map(dir => dir.label).join('、')}）` : ''}`
  }
  const quota = quotaOf(node, harness)
  if (quota.exhausted) return `${harness} 额度已用完${quota.resetAt === undefined ? '' : `，预计 ${formatResetAt(quota.resetAt)}`}`
  const circuit = await checkHarnessCircuit(device.meshonalDir, deviceAgentTarget(node.id, harness))
  return circuit.open ? `${harness} 冷却中（${coolingNote(circuit)}）` : undefined
}

/** 给一件事挑设备：能接的排好序，不能接的逐台说明原因。先避开快没额度的，再挑最闲的。 */
export async function matchTeamNodes(stores: TeamHubScope, criteria: NodeMatchCriteria): Promise<{ matches: TeamNodeMatch[]; rejected: TeamNodeRejection[] }> {
  const devices = (await devicesOf(stores, criteria.personalActorId)).filter(({ node }) => criteria.nodeId === undefined || node.id === criteria.nodeId)
  const judged = await Promise.all(devices.map(async device => ({ device, reason: await unfit(device, criteria) })))
  const load = ({ active, node }: Device) => active / (node.maxConcurrency ?? 1)
  const short = ({ node }: Device) => { const { remainingPct = 100 } = quotaOf(node, criteria.harness); return remainingPct <= 10 ? 100 - remainingPct : 0 }
  const fit = judged.flatMap(({ device, reason }) => reason === undefined ? [device] : [])
    .sort((a, b) => short(a) - short(b) || load(a) - load(b) || a.active - b.active || a.node.id.localeCompare(b.node.id))
  return {
    matches: fit.map(device => {
      const { remainingPct } = quotaOf(device.node, criteria.harness)
      const why = [`在跑 ${device.active}/${device.node.maxConcurrency ?? 1}`, remainingPct === undefined ? '' : `剩余额度 ${Math.round(remainingPct)}%`, device.grant ? `${device.node.ownerId} 借出` : ''].filter(Boolean).join('，')
      return { ...deviceViews(device).find(item => item.harness === criteria.harness)!, why, healthDir: device.meshonalDir }
    }),
    rejected: judged.flatMap(({ device, reason }) => reason === undefined ? [] : [{ id: device.node.id, name: nameOf(device.node), reason }]),
  }
}

/** 派不出去时写明每台差在哪；开头这句是 harness-failure 认「远端设备不可用」的依据，改时一起改。 */
export function noDeviceMessage({ harness, nodeId }: Pick<NodeMatchCriteria, 'harness' | 'nodeId'>, rejected: TeamNodeRejection[]): string {
  const detail = rejected.length ? rejected.slice(0, 6).map(({ name, reason }) => `${name} ${reason}`).join('；')
    : nodeId ? `找不到设备 ${nodeId}，可能已移除、还没连上过，或机主收回了借用`
      : '这个空间还没有连上过设备。到「设备」页添加电脑，或在「我的设备」里把你的电脑借给这个空间'
  return `没有可用的远端设备能跑 ${harness}：${detail}`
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
  const from = (await lentHubs(stores)).find(item => item.nodeIds.includes(nodeId))
  const lent: Lent | undefined = from && { spaceId: from.spaceId, home: workFile(stores) }
  return access(from?.hub ?? stores, true, (state, now) => {
    const existing = state.jobs.find((job) => job.id === id)
    if (existing) {
      if (existing.nodeId !== nodeId || existing.harness !== harness || existing.prompt !== prompt || existing.actorId !== actorId) {
        throw new HttpError(409, '任务 ID 已用于不同任务')
      }
      return { id }
    }
    const node = state.nodes.find((node) => node.id === nodeId)
    if (!node || !online(node, now) || !nodeSupportsHarness(node, harness)) throw new HttpError(409, 'Worker 离线或 harness 不匹配')
    if (lent) {
      const grant = canLend(stores.config.members, node.ownerId!) ? node.grants?.find(item => item.spaceId === lent.spaceId) : undefined
      if (!grant) throw new HttpError(403, '机主没有把这台设备借给本空间，或已经收回')
      const problem = !grant.agents.includes(harness) ? `机主没有借出 ${harness}`
        : input.pipeline && grant.scope !== 'pipeline' ? '机主只借出了单次任务，没有放开流水线'
          : !node.dirs?.some(dir => dir.id === grant.dir && dir.git) ? '借出的目录不在了，或不是 Git 仓库；请机主在「我的设备」里重新选' : undefined
      if (problem) throw new HttpError(409, problem)
      const { personalActor: _, ...job } = input
      state.jobs.push({ ...job, status: 'queued', generation: node.generation, workspace: 'worktree', dir: grant.dir, lent })
      return { id }
    }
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
  const home = workFile(stores)
  const cancelIn = async (hub: TeamHubScope, mine: (job: Job) => boolean): Promise<boolean> => {
    let cancelled: Job | undefined
    const found = await access(hub, false, state => {
      const job = state.jobs.find(item => item.id === id && mine(item))
      if (job && occupied(job)) {
        job.status = 'failed'
        job.result = reason
        cancelled = job
      }
      return !!job
    }, () => !!cancelled)
    if (cancelled) notifySettled(workFile(hub), cancelled)
    return found
  }
  if (await cancelIn(stores, job => !job.lent && (!job.personalActor || job.actorId === personalActorId))) return
  for (const { hub } of await lentHubs(stores)) if (await cancelIn(hub, job => job.lent?.home === home)) return
  throw new HttpError(404, '作业不存在')
}

/** 机主改了借出范围：立刻生效，不等设备下一次轮询；收回的空间派来的作业随即结束。 */
export async function updateDeviceGrants(hub: TeamHubScope, nodeId: string, grants: DeviceGrant[]): Promise<void> {
  const ended: Job[] = []
  await access(hub, true, state => {
    const node = state.nodes.find(item => item.id === nodeId)
    if (node) node.grants = grants
    for (const job of state.jobs) {
      if (job.nodeId !== nodeId || !job.lent || !occupied(job) || lentAllowed(job, grants)) continue
      job.status = 'failed'
      job.result = TAKEN_BACK
      delete job.claim
      ended.push(job)
    }
  })
  for (const job of ended) notifySettled(workFile(hub), job)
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
    const waiting = canTakeMore ? state.jobs.filter((candidate) =>
      candidate.nodeId === worker.id
      && sameAdmission(candidate, worker)
      && candidate.status === 'queued'
      && (!worker.ownerId || (candidate.lent ? lentAllowed(candidate, worker.grants) : candidate.personalActor && candidate.actorId === worker.ownerId))
      && (!availableSet || availableSet.has(candidate.harness))) : []
    // 机主自己在等的对话先走，借出去的活排后面
    const job = waiting.find(candidate => !candidate.lent) ?? waiting[0]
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
  let ended: Job | undefined
  const { cancelled, keys } = await access(stores, true, (state, now) => {
    const job = state.jobs.find((item) => item.id === id && item.nodeId === worker.id && sameAdmission(item, worker))
    if (!job?.claim || job.claim.id !== claimId || job.claim.session !== worker.session) throw new HttpError(409, 'Worker 任务认领不匹配')
    const node = state.nodes.find((item) => item.id === worker.id)
    if (node) node.seenAt = now
    if (endIfTakenBack(job, worker)) ended = job
    if (job.status !== 'running') return { cancelled: true, keys: [] }
    job.claim.expiresAt = now + TEAM_LEASE_MS
    job.eventsCount = (job.eventsCount ?? 0) + events.length
    return { cancelled: false, keys: audiences(file, job) }
  })
  if (ended) notifySettled(file, ended)
  const listeners = keys.flatMap(key => [...eventSubscribers.get(key) ?? []])
  for (const event of events) for (const listener of listeners) {
    try { listener(event) } catch {}
  }
  return { ok: true, cancelled }
}

export async function updateTeamClaim(stores: TeamHubScope, worker: WorkerIdentity, id: string, claimId: string, outcome?: TeamJobOutcome): Promise<{ ok: true }> {
  let settled: Job | undefined
  const takenBack = await access(stores, true, (state, now) => {
    const job = state.jobs.find((job) => job.id === id && job.nodeId === worker.id && sameAdmission(job, worker))
    if (!job?.claim || job.claim.id !== claimId || job.claim.session !== worker.session) throw new HttpError(409, 'Worker 任务认领不匹配')
    if (endIfTakenBack(job, worker)) { settled = job; return true }
    if (job.status !== 'running') {
      if (outcome && outcome.status === job.status && outcome.result === job.result) return false
      throw new HttpError(409, 'Worker 任务认领已结束')
    }
    const node = state.nodes.find((node) => node.id === worker.id)
    if (node) {
      node.seenAt = now
      if (outcome && node.activeJobIds) node.activeJobIds = node.activeJobIds.filter(item => item !== id)
    }
    if (outcome) {
      Object.assign(job, outcome)
      settled = job
    } else {
      job.claim.expiresAt = now + TEAM_LEASE_MS
    }
    return false
  })
  if (settled) notifySettled(workFile(stores), settled)
  if (takenBack) throw new HttpError(409, 'Worker 任务认领已结束')
  return { ok: true }
}
