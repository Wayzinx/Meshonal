import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  DeviceSetupDirective,
  DeviceSetupKind,
  DeviceSetupStatus,
  DeviceSetupTaskView,
  ProjectStores,
} from '@meshonal/core'
import { storagePath } from './team-storage.js'

/**
 * Hub 侧远端设备挂起配置请求队列（docs/design/42 §6，借鉴 multica 的挂起请求 + Link poll 模式）。
 *
 * 安全不变量：
 * 1. set-key 的明文密钥只保存在进程内 ephemeralSecrets Map（带 5 分钟 TTL），
 *    在对应设备 poll 领取的瞬间立即删除，绝不落盘、绝不写入审计日志、绝不回传给任何 GET 接口。
 * 2. 下发指令只含 { id, kind, agent, env? }，绝不携带可执行命令；设备端按内置 AGENT_SETUP 表执行。
 */
const SECRET_TTL_MS = 5 * 60_000
const COMPLETED_TTL_MS = 15 * 60_000
const MAX_TASKS_PER_NODE = 20
const MAX_LOG_LINES = 200

interface EphemeralSecret {
  value: string
  expiresAt: number
}

interface StoredTask extends DeviceSetupTaskView {
  pending: boolean
}

const tasksByNode = new Map<string, StoredTask[]>()
const tasksById = new Map<string, { key: string; task: StoredTask }>()
const ephemeralSecrets = new Map<string, EphemeralSecret>()

const nodeKey = (stores: Pick<ProjectStores, 'meshonalDir'>, nodeId: string) =>
  `${storagePath(join(stores.meshonalDir, 'runs', '.team-hub', 'state.json'))}\0${nodeId}`

function sweep(key: string, now = Date.now()): StoredTask[] {
  const list = tasksByNode.get(key)
  if (!list?.length) return []
  const kept: StoredTask[] = []
  for (const task of list) {
    // 超过 5 分钟未被设备领取的挂起指令自动失效并销毁一次性密钥
    if (task.pending && now - Date.parse(task.startedAt) > SECRET_TTL_MS) {
      task.pending = false
      task.status = 'failed'
      task.error = '等待设备领取指令超时（设备可能离线或 Link 版本过旧）'
      task.endedAt = new Date(now).toISOString()
      task.updatedAt = task.endedAt
      ephemeralSecrets.delete(task.id)
    }
    const secret = ephemeralSecrets.get(task.id)
    if (secret && secret.expiresAt <= now) ephemeralSecrets.delete(task.id)
    const finishedAt = task.endedAt ? Date.parse(task.endedAt) : undefined
    if (finishedAt && now - finishedAt > COMPLETED_TTL_MS) {
      tasksById.delete(task.id)
      ephemeralSecrets.delete(task.id)
      continue
    }
    kept.push(task)
  }
  if (kept.length > MAX_TASKS_PER_NODE) {
    const dropped = kept.splice(0, kept.length - MAX_TASKS_PER_NODE)
    for (const item of dropped) {
      tasksById.delete(item.id)
      ephemeralSecrets.delete(item.id)
    }
  }
  if (kept.length) tasksByNode.set(key, kept)
  else tasksByNode.delete(key)
  return kept
}

function toView(task: StoredTask): DeviceSetupTaskView {
  return {
    id: task.id,
    nodeId: task.nodeId,
    kind: task.kind,
    agent: task.agent,
    ...(task.env ? { env: task.env } : {}),
    status: task.status,
    ...(task.command ? { command: task.command } : {}),
    log: [...task.log],
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    ...(task.endedAt ? { endedAt: task.endedAt } : {}),
    ...(task.version ? { version: task.version } : {}),
    ...(task.models ? { models: [...task.models] } : {}),
    ...(task.authUrl ? { authUrl: task.authUrl } : {}),
    ...(task.deviceCode ? { deviceCode: task.deviceCode } : {}),
    ...(task.error ? { error: task.error } : {}),
  }
}

export function enqueueDeviceSetup(
  stores: Pick<ProjectStores, 'meshonalDir'>,
  input: {
    nodeId: string
    kind: DeviceSetupKind
    agent: string
    env?: string
    value?: string
    command?: string
  },
): DeviceSetupTaskView {
  const key = nodeKey(stores, input.nodeId)
  const now = Date.now()
  const list = sweep(key, now)
  // 同设备同 agent 的安装 / 登录 / 列模型 / 探测去重，避免重复触发
  if (input.kind !== 'set-key' && input.kind !== 'delete-key') {
    const existing = list.find(
      (t) => t.kind === input.kind && t.agent === input.agent && (t.status === 'queued' || t.status === 'running' || t.status === 'waiting_auth'),
    )
    if (existing) return toView(existing)
  }
  const iso = new Date(now).toISOString()
  const task: StoredTask = {
    id: randomUUID(),
    nodeId: input.nodeId,
    kind: input.kind,
    agent: input.agent,
    ...(input.env ? { env: input.env } : {}),
    ...(input.command ? { command: input.command } : {}),
    status: 'queued',
    log: ['已入队，等待设备下次轮询领取…'],
    startedAt: iso,
    updatedAt: iso,
    pending: true,
  }
  if (input.kind === 'set-key' && input.value !== undefined) {
    ephemeralSecrets.set(task.id, { value: input.value, expiresAt: now + SECRET_TTL_MS })
  }
  list.push(task)
  tasksByNode.set(key, list)
  tasksById.set(task.id, { key, task })
  return toView(task)
}

/** 设备 /poll 时领取一条待执行的挂起指令；set-key 的一次性明文在此刻取出并立刻销毁。 */
export function takePendingSetupDirective(stores: Pick<ProjectStores, 'meshonalDir'>, nodeId: string): DeviceSetupDirective | undefined {
  const key = nodeKey(stores, nodeId)
  const now = Date.now()
  const list = sweep(key, now)
  const next = list.find((t) => t.pending)
  if (!next) return undefined
  next.pending = false
  next.status = 'running'
  next.updatedAt = new Date(now).toISOString()
  const secret = ephemeralSecrets.get(next.id)
  if (secret) ephemeralSecrets.delete(next.id)
  return {
    id: next.id,
    kind: next.kind,
    agent: next.agent,
    ...(next.env ? { env: next.env } : {}),
    ...(secret && secret.expiresAt > now ? { value: secret.value } : {}),
  }
}

export function reportDeviceSetupProgress(
  stores: Pick<ProjectStores, 'meshonalDir'>,
  nodeId: string,
  report: {
    id: string
    status: DeviceSetupStatus
    command?: string
    log?: string[]
    version?: string
    models?: string[]
    authUrl?: string
    deviceCode?: string
    error?: string
  },
): DeviceSetupTaskView | undefined {
  const key = nodeKey(stores, nodeId)
  const found = tasksById.get(report.id)
  if (!found || found.key !== key) return undefined
  const { task } = found
  const now = new Date().toISOString()
  task.pending = false
  task.status = report.status
  task.updatedAt = now
  if (report.command) task.command = report.command.slice(0, 300)
  if (report.log) task.log = report.log.slice(-MAX_LOG_LINES).map((line) => line.slice(0, 500))
  if (report.version) task.version = report.version.slice(0, 64)
  if (report.models) task.models = report.models.slice(0, 64)
  if (report.authUrl) task.authUrl = report.authUrl.slice(0, 1024)
  if (report.deviceCode) task.deviceCode = report.deviceCode.slice(0, 64)
  if (report.error) task.error = report.error.slice(0, 400)
  if (report.status === 'succeeded' || report.status === 'failed') {
    task.endedAt = now
    ephemeralSecrets.delete(task.id)
  }
  return toView(task)
}

export function getDeviceSetupTask(stores: Pick<ProjectStores, 'meshonalDir'>, nodeId: string, taskId: string): DeviceSetupTaskView | undefined {
  const key = nodeKey(stores, nodeId)
  sweep(key)
  const found = tasksById.get(taskId)
  if (!found || found.key !== key) return undefined
  return toView(found.task)
}

export function listDeviceSetupTasks(stores: Pick<ProjectStores, 'meshonalDir'>, nodeId: string): DeviceSetupTaskView[] {
  return sweep(nodeKey(stores, nodeId)).map(toView)
}

export function clearDeviceSetup(stores: Pick<ProjectStores, 'meshonalDir'>, nodeId: string): void {
  const key = nodeKey(stores, nodeId)
  const list = tasksByNode.get(key)
  if (list) {
    for (const item of list) {
      tasksById.delete(item.id)
      ephemeralSecrets.delete(item.id)
    }
    tasksByNode.delete(key)
  }
}
