import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, normalize } from 'node:path'
import type { AgentQuota, DeviceAgentCapability, HarnessEvent, ProjectStores, Usage } from '@meshonal/core'
import { body, HttpError, json, text } from './http.js'
import type { LinkBundleProvider } from './link-bundle.js'
import { admissionAllowsHarness, isLinkHarness, validateDeviceTags, WORKER_TOKEN, type TeamAdmissions } from './team-admissions.js'
import {
  ackTeamNodeUpdate,
  appendTeamJobEvents,
  pollTeamJob,
  TEAM_ARTIFACTS_BYTES,
  TEAM_DIFF_BYTES,
  TEAM_FINAL_TEXT_BYTES,
  TEAM_LEASE_MS,
  TEAM_RESULT_BYTES,
  teamId,
  updateTeamClaim,
  type PollMetadata,
  type TeamJobFile,
  type TeamJobOutcome,
} from './team-hub.js'

export const TEAM_WORKER_PATH = '/api/team-worker/'

function loopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function parseAgents(value: unknown): DeviceAgentCapability[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 32) throw new HttpError(400, 'agents 必须是最多 32 项的数组')
  const seen = new Set<string>()
  const result: DeviceAgentCapability[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'agent 描述格式不合法')
    const item = raw as Record<string, unknown>
    const harness = teamId(text(item.harness, 'agents[].harness'))
    if (seen.has(harness)) continue
    seen.add(harness)
    if (typeof item.available !== 'boolean') throw new HttpError(400, 'agents[].available 必须是布尔值')
    const transport = item.transport
    if (transport !== undefined && transport !== 'cli' && transport !== 'acp' && transport !== 'custom') {
      throw new HttpError(400, 'agents[].transport 不合法')
    }
    const models = item.models === undefined ? undefined
      : Array.isArray(item.models) && item.models.length <= 64 && item.models.every(m => typeof m === 'string' && m.length <= 128)
        ? (item.models as string[])
        : (() => { throw new HttpError(400, 'agents[].models 格式不合法') })()
    result.push({
      harness,
      available: item.available,
      ...(typeof item.displayName === 'string' ? { displayName: item.displayName.slice(0, 64) } : {}),
      ...(transport ? { transport } : {}),
      ...(typeof item.reason === 'string' ? { reason: item.reason.slice(0, 200) } : {}),
      ...(typeof item.version === 'string' ? { version: item.version.slice(0, 64) } : {}),
      ...(models?.length ? { models } : {}),
    })
  }
  return result
}

function parsePollMetadata(input: Record<string, unknown>): PollMetadata | undefined {
  const agents = parseAgents(input.agents)
  const tags = validateDeviceTags(input.tags)
  const platform = input.platform === undefined ? undefined
    : input.platform === 'mac' || input.platform === 'linux' ? input.platform
      : (() => { throw new HttpError(400, 'platform 仅支持 mac / linux') })()
  const maxConcurrency = input.maxConcurrency === undefined ? undefined
    : typeof input.maxConcurrency === 'number' && Number.isSafeInteger(input.maxConcurrency) && input.maxConcurrency >= 1 && input.maxConcurrency <= 16
      ? input.maxConcurrency
      : (() => { throw new HttpError(400, 'maxConcurrency 必须是 1–16 的整数') })()
  const workspaceModes = input.workspaceModes === undefined ? undefined
    : Array.isArray(input.workspaceModes) && input.workspaceModes.every(m => m === 'shared' || m === 'worktree')
      ? [...new Set(input.workspaceModes as Array<'shared' | 'worktree'>)]
      : (() => { throw new HttpError(400, 'workspaceModes 仅支持 shared / worktree') })()
  const linkVersion = input.linkVersion === undefined
    ? undefined
    : typeof input.linkVersion === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(input.linkVersion)
      ? input.linkVersion
      : (() => { throw new HttpError(400, 'linkVersion 格式不合法') })()
  const canSelfUpdate = input.canSelfUpdate === undefined
    ? undefined
    : typeof input.canSelfUpdate === 'boolean'
      ? input.canSelfUpdate
      : (() => { throw new HttpError(400, 'canSelfUpdate 必须是布尔值') })()
  const managedService = input.managedService === undefined
    ? undefined
    : typeof input.managedService === 'boolean'
      ? input.managedService
      : (() => { throw new HttpError(400, 'managedService 必须是布尔值') })()
  const quota = input.quota === undefined
    ? undefined
    : Array.isArray(input.quota) && input.quota.length <= 16
      ? (input.quota as AgentQuota[])
      : (() => { throw new HttpError(400, 'quota 格式不合法') })()
  if (!agents && !tags && !platform && maxConcurrency === undefined && !workspaceModes && !linkVersion && canSelfUpdate === undefined && managedService === undefined && !quota) return undefined
  return { agents, tags, platform, maxConcurrency, workspaceModes, linkVersion, canSelfUpdate, managedService, quota }
}

function parseEvents(value: unknown): HarnessEvent[] {
  if (!Array.isArray(value) || value.length > 100) throw new HttpError(400, 'events 必须是最多 100 条的事件数组')
  const validTypes = new Set(['started', 'message', 'tool_call', 'usage', 'compacted'])
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !validTypes.has(String((item as { type?: unknown }).type))) {
      throw new HttpError(400, '事件格式不合法')
    }
  }
  return value as HarnessEvent[]
}

function safeRelativeArtifactPath(path: string): string {
  const normalized = normalize(path.replaceAll('\\', '/'))
  if (!normalized || isAbsolute(normalized) || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('\0')) {
    throw new HttpError(400, `产物路径不合法：${path}`)
  }
  return normalized
}

function parseArtifacts(value: unknown): TeamJobFile[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 32) throw new HttpError(400, 'artifacts 必须是最多 32 个文件的数组')
  let total = 0
  const files: TeamJobFile[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'artifacts 条目格式不合法')
    const { path, content } = raw as Record<string, unknown>
    if (typeof path !== 'string' || typeof content !== 'string') throw new HttpError(400, 'artifacts 条目需要字符串 path 和 content')
    const safePath = safeRelativeArtifactPath(path)
    total += Buffer.byteLength(content)
    if (total > TEAM_ARTIFACTS_BYTES) throw new HttpError(400, 'artifacts 总大小超过 512 KiB')
    files.push({ path: safePath, content })
  }
  return files
}

function parseUsage(value: unknown): Usage | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'usage 格式不合法')
  const raw = value as Record<string, unknown>
  if (typeof raw.inputTokens !== 'number' || typeof raw.outputTokens !== 'number' || raw.inputTokens < 0 || raw.outputTokens < 0) {
    throw new HttpError(400, 'usage token 数量不合法')
  }
  return {
    inputTokens: Math.floor(raw.inputTokens),
    outputTokens: Math.floor(raw.outputTokens),
    ...(typeof raw.cachedTokens === 'number' && raw.cachedTokens >= 0 ? { cachedTokens: Math.floor(raw.cachedTokens) } : {}),
    ...(typeof raw.costUsd === 'number' && raw.costUsd >= 0 ? { costUsd: raw.costUsd } : {}),
  }
}

export function teamWorkerApi(
  admissions: TeamAdmissions,
  storesFor: (spaceId: string) => Promise<ProjectStores | undefined>,
  linkBundle?: LinkBundleProvider,
) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    response.setHeader('cache-control', 'no-store')
    const route = /^\/api\/team-worker\/v1\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(link|poll|heartbeat|events|finish|link-bundle|update-ack)$/.exec(url.pathname)
    if (!route || request.method !== 'POST') throw new HttpError(404, 'Worker API 不存在')
    if (!loopback(request.socket.remoteAddress) || request.headers.origin !== undefined) throw new HttpError(403, 'Worker API 只接受本机、TLS 反代或隧道连接')
    const space = route[1]!, node = route[2]!, action = route[3]
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new HttpError(415, 'Worker 请求必须使用 application/json')
    const maxBody = action === 'finish' ? 1024 * 1024 : action === 'events' ? 128 * 1024 : action === 'poll' ? 64 * 1024 : 4096
    const input = await body(request, false, maxBody)
    if (action === 'link') {
      if (!isLinkHarness(input.harness)) throw new HttpError(400, 'Team Link 不支持该 harness')
      if (typeof input.code !== 'string' || !WORKER_TOKEN.test(input.code)) throw new HttpError(401, 'Team Link 连接码无效或已失效')
      if (!await storesFor(space)) throw new HttpError(404, '空间不存在')
      json(response, await admissions.exchange(space, node, input.code, input.harness))
      return
    }
    const token = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(request.headers.authorization ?? '')?.[1]
    await admissions.authorize(space, node, token, async admission => {
      const requestedHarness = typeof input.harness === 'string' ? input.harness : ''
      if (!requestedHarness || !admissionAllowsHarness(admission, requestedHarness)) throw new HttpError(403, 'Worker harness 不匹配')
      const stores = await storesFor(space)
      if (!stores) throw new HttpError(404, '空间不存在')
      const generation = 'generation' in admission ? admission.generation : undefined
      const worker = { id: node, harness: admission.harness, session: teamId(text(input.session, 'session')), generation }
      if (action === 'link-bundle') {
        const asset = await linkBundle?.()
        if (!asset) throw new HttpError(404, 'Hub 尚未生成可下发的 meshonal-link.mjs')
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(asset.bytes),
          'x-meshonal-link-build': asset.buildId,
          'x-meshonal-link-sha256': asset.sha256,
        })
        response.end(asset.content)
        return
      }
      if (action === 'update-ack') {
        const buildId = typeof input.buildId === 'string' && /^[A-Za-z0-9._-]{4,64}$/.test(input.buildId) ? input.buildId : (() => { throw new HttpError(400, 'buildId 不合法') })()
        if (typeof input.ok !== 'boolean') throw new HttpError(400, 'ok 必须是布尔值')
        const error = typeof input.error === 'string' ? input.error : undefined
        json(response, await ackTeamNodeUpdate(stores, worker, buildId, input.ok, error))
        return
      }
      if (action === 'poll') {
        if (typeof input.poll !== 'number' || !Number.isSafeInteger(input.poll) || input.poll < 1) throw new HttpError(400, 'Worker 轮询序号不合法')
        const meta = parsePollMetadata(input)
        const asset = await linkBundle?.()
        json(response, await pollTeamJob(stores, worker, input.poll, meta, asset ? { buildId: asset.buildId, sha256: asset.sha256, bytes: asset.bytes } : undefined))
        return
      }
      const id = teamId(text(input.id, 'id'))
      const claimId = teamId(text(input.claimId, 'claimId'))
      if (action === 'heartbeat') {
        await updateTeamClaim(stores, worker, id, claimId)
        json(response, { leaseMs: TEAM_LEASE_MS })
        return
      }
      if (action === 'events') {
        const events = parseEvents(input.events)
        json(response, await appendTeamJobEvents(stores, worker, id, claimId, events))
        return
      }
      const { status, result } = input
      if ((status !== 'succeeded' && status !== 'failed') || typeof result !== 'string' || Buffer.byteLength(result) > TEAM_RESULT_BYTES) {
        throw new HttpError(400, 'Worker 结果状态不合法或超过 16 KiB')
      }
      const outcome: TeamJobOutcome = { status, result }
      if (input.finalText !== undefined) {
        if (typeof input.finalText !== 'string' || Buffer.byteLength(input.finalText) > TEAM_FINAL_TEXT_BYTES) {
          throw new HttpError(400, 'finalText 必须是字符串且不超过 256 KiB')
        }
        outcome.finalText = input.finalText
      }
      if (input.sessionId !== undefined) {
        if (typeof input.sessionId !== 'string' || input.sessionId.length > 256) throw new HttpError(400, 'sessionId 不合法')
        outcome.sessionId = input.sessionId
      }
      if (input.usage !== undefined) outcome.usage = parseUsage(input.usage)
      if (input.structured !== undefined) outcome.structured = input.structured
      if (input.artifacts !== undefined) outcome.artifacts = parseArtifacts(input.artifacts)
      if (input.gitDiff !== undefined) {
        if (typeof input.gitDiff !== 'string' || Buffer.byteLength(input.gitDiff) > TEAM_DIFF_BYTES) {
          throw new HttpError(400, 'gitDiff 必须是字符串且不超过 256 KiB')
        }
        outcome.gitDiff = input.gitDiff
      }
      if (input.changedFiles !== undefined) {
        if (!Array.isArray(input.changedFiles) || input.changedFiles.length > 500 || input.changedFiles.some(f => typeof f !== 'string' || f.length > 512)) {
          throw new HttpError(400, 'changedFiles 格式不合法')
        }
        outcome.changedFiles = input.changedFiles as string[]
      }
      json(response, await updateTeamClaim(stores, worker, id, claimId, outcome))
    })
  }
}
