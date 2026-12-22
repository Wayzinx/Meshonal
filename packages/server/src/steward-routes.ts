import { validateStewardRuntime } from '@meshonal/core'
import { handoffRequest } from './handoff-request.js'
import { StewardMcp } from './steward-mcp.js'
import { stewardRuntime } from './steward-runtime.js'
import { stewardConfigPatch } from './steward-config-patch.js'
import { addHandoff, deleteThreadAndHandoffs, listHandoffs } from './steward-handoffs.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, join, resolve } from 'node:path'
import { readdir } from 'node:fs/promises'
import { applyEdits } from '@meshonal/workflow-source'
import {
  findEntities,
  findInput,
  findLimit,
  stewardPicks,
  StewardAgent,
  StewardError,
  stewardId,
  stewardUserId,
  stewardActor,
  stewardName,
  buildDigest,
  refreshRisks,
  setRiskState,
  productMetrics,
  recordProductEvent,
  stewardSuggestions,
  startDigestScheduler,
  unreadFeed,
  requireRole,
  openProject,
  stewardUndoCommands,
  exportOtelSpans,
  fromStewardMessage,
  traceToSuiteCase,
  appendSuiteCaseJsonl,
  readStewardMemory,
  type CommandRegistry,
  type EvalCaseDifficulty,
  type ProjectStores,
  type LeadStewardReview,
  type ProviderBridge,
  type StewardDeps,
  type StewardPrefs,
  type StewardPostRequest,
  type ProposalDecisionRequest,
  type ProductEvent,
  type RiskStateRequest,
  type StewardFeedItem,
  type StewardStreamEvent,
} from '@meshonal/core'
import { actorLabel, ensureSuiteManifest, notifyEvalChange, suitesRoot } from './eval-suite-runner.js'
import {
  discoverSpaces,
  spaceId,
  spaceSummary,
  workflowStore,
  projectCommands,
  auditSpace,
} from './space.js'
import { createServerCommandRegistry } from './space-admin.js'
import { actor, authorize, body, HttpError, safeId, text, validateWriteRequest } from './http.js'
import { liveStream } from './live-stream.js'
import { STREAMING, type Handler, type RequestContext } from './routes.js'
import type { LeadMention } from './space-routes.js'
import type { AccountDevices } from './account-devices.js'
import { deviceJobId, deviceSessions } from './device-sessions.js'
import type { TeamAdmissions } from './team-admissions.js'
import type { SshDeviceManager } from './team-ssh.js'
import { listSpaceDevices } from './team-device-routes.js'
import { stewardNodes } from './steward-nodes.js'
import type { RuntimeResolver } from './node-followup-runtime.js'
import * as teamHub from './team-hub.js'

import type { MobilePushNotification } from './mobile-push.js'

export interface StewardRouteDeps {
  spacesDir?: string
  projectDir?: string
  registry?: Map<string, ProjectStores>
  teamAdmissions?: TeamAdmissions
  sshDevices?: SshDeviceManager
  /** 账号级设备（docs/design/46 §5）：个人管家里的设备会话用；总管不接。 */
  accountDevices?: AccountDevices
  /** 手机端可选推送回调（docs/design/47）：仅个人管家回合完成/失败/提案时触发。 */
  onMobileNotify?: (userId: string, event: MobilePushNotification) => void | Promise<void>
  serverCommands?: CommandRegistry
  onLeadMention?: (
    dir: string,
    requirementId: string,
    message: Parameters<LeadMention>[1],
  ) => void | Promise<void>
  commands?: (stores: ProjectStores) => CommandRegistry | Promise<CommandRegistry>
  resolveChat?: (prefs: StewardPrefs, userId: string) => Promise<StewardDeps['chat']>
  explicitMembership?(): boolean
  /** 空间的执行器运行时：把话转给已结束的节点时，用它接着原会话追问（docs/design/46 §10）。 */
  nodeRuntime?: RuntimeResolver
  prepareStores?: (stores: ProjectStores) => Promise<ProjectStores>
  connections?: Set<() => void>
  mcpUrl?: () => string
  /** 协议桥：管家选了协议对不上的 harness × 模型时用（docs/design/31）。 */
  bridge?: ProviderBridge
  steward?: Partial<
    Pick<StewardDeps, 'chat' | 'now' | 'extraRisks' | 'systemPrompt' | 'leadTimeoutMs'>
  >
}
export function createStewardDeps(
  options: StewardRouteDeps,
  userId: string,
  shared?: { stores: ProjectStores; actingUser(): string; runAs?<T>(id: string, fn: () => Promise<T>): Promise<T> },
): StewardDeps {
  const by = () => ({ type: 'human' as const, id: shared?.actingUser() ?? stewardUserId(userId) })
  const requireViewer = (stores: ProjectStores) => {
    const actor = by()
    if (options.explicitMembership?.() && !stores.config.members?.some(member => member.id === actor.id)) throw new StewardError(403, '没有该空间的访问权限')
    requireRole(stores, actor, 'viewer', '管家查询空间')
  }
  const all = async () => {
    const fresh = shared ? [await openProject(shared.stores.projectDir)] : options.registry
      ? await Promise.all([...options.registry.values()].map((s) => openProject(s.projectDir)))
      : options.spacesDir
        ? await discoverSpaces(options.spacesDir)
        : [await openProject(options.projectDir ?? process.cwd())]
    return Promise.all(
      fresh.map(async (stores) => {
        stores.kb ??= options.registry?.get(spaceId(stores))?.kb
        return options.prepareStores ? options.prepareStores(stores) : stores
      }),
    )
  }
  return {
    ...options.steward,
    identity: shared ? 'space' : 'personal',
    actingUser: shared?.actingUser,
    runAs: shared?.runAs,
    dataDir: (id) => shared ? join(shared.stores.meshonalDir, 'space-steward') :
      options.spacesDir
        ? join(resolve(options.spacesDir), '.steward', stewardUserId(id))
        : join(resolve(options.projectDir ?? process.cwd()), '.meshonal/steward', stewardUserId(id)),
    spaces: async () => {
      const visible = (await all()).filter((stores) => {
        try {
          requireViewer(stores)
          return true
        } catch {
          return false
        }
      })
      return Promise.all(visible.map(spaceSummary))
    },
    open: async (id) => {
      stewardId(id)
      const stores = (await all()).find((s) => spaceId(s) === id)
      if (!stores) throw new StewardError(404, '空间不存在，请刷新空间列表')
      try {
        requireViewer(stores)
      } catch {
        throw new StewardError(403, '没有该空间的访问权限，请联系空间管理员')
      }
      const workflows = workflowStore(stores)
      const local = projectCommands(stores)
      const commands: CommandRegistry = {
        list: () => local.list(),
        run: async (commandId, input, context) => {
          if (commandId === 'config.patch' && typeof input.baseHash === 'string') {
            requireRole(stores, context.actor, 'maintainer', commandId)
            if (!context.reason?.trim()) throw new StewardError(400, '写操作必须说明原因')
            const audit = (phase: 'requested' | 'finished', response?: unknown) => auditSpace(stores, context.actor, context.reason!, JSON.stringify({ id: commandId, input, ...context, phase, response }))
            await audit('requested')
            try {
              const result = await stewardConfigPatch(stores, input, context.actor, context.reason)
              const response = { ok: true, message: '修改配置已执行', result }
              await audit('finished', response)
              return response
            } catch (error) {
              await audit('finished', { ok: false, message: error instanceof Error ? error.message : String(error) })
              throw error
            }
          }
          const runtime =
            options.commands && /^(run\.|task\.)/.test(commandId)
              ? await options.commands(stores)
              : local
          return runtime.run(commandId, input, context)
        },
      }
      return {
        id,
        name: stores.config.project.name,
        dir: stores.projectDir,
        stores,
        commands: stewardUndoCommands(stores, commands, (by, reason, message) =>
          auditSpace(stores, by, reason, message),
        ),
        workflows,
        ...(options.teamAdmissions ? {
          devices: {
            list: async () => (await listSpaceDevices(stores, options.teamAdmissions!, options.sshDevices, undefined, options.explicitMembership?.() && !shared ? { id: by().id, admin: false } : undefined)).devices,
            jobs: async () => (await teamHub.teamJobs(stores, options.explicitMembership?.() && !shared ? by().id : undefined)).map((job) => ({
              id: job.id,
              nodeId: job.nodeId,
              harness: job.harness,
              status: job.status,
              ...(job.result !== undefined ? { result: job.result } : {}),
              ...(job.changedFiles?.length ? { changedFiles: job.changedFiles } : {}),
            })),
            dispatch: async (input) => {
              try {
                requireRole(stores, by(), 'member', '派发远端设备任务')
              } catch {
                throw new StewardError(403, '派发远端设备任务需要成员权限，请联系管理员')
              }
              const person = options.explicitMembership?.() && !shared ? by().id : undefined
              const criteria = {
                harness: input.harness,
                nodeId: input.nodeId,
                platform: input.platform,
                tags: input.tags,
                workspace: input.workspace,
                personalActorId: person,
              }
              const { matches: [node], rejected } = await teamHub.matchTeamNodes(stores, criteria)
              if (!node) throw new StewardError(409, teamHub.noDeviceMessage(criteria, rejected))
              const jobId = `steward-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
              await teamHub.enqueueTeamJob(stores, {
                id: jobId,
                nodeId: node.id,
                harness: input.harness,
                prompt: input.prompt,
                actorId: by().id,
                ...(node.ownerId && !node.lent && person ? { personalActor: true } : {}),
                ...(input.model ? { model: input.model } : {}),
                ...(node.ownerId ? { workspace: 'worktree' as const } : input.workspace ? { workspace: input.workspace } : {}),
              })
              return { jobId, nodeId: node.id, ...(node.displayName ? { displayName: node.displayName } : {}), harness: input.harness, status: 'queued' as const, why: node.why }
            },
            cancel: async (jobId, reason) => {
              try {
                requireRole(stores, by(), 'member', '取消远端设备任务')
              } catch {
                throw new StewardError(403, '取消远端设备任务需要成员权限，请联系管理员')
              }
              await teamHub.cancelTeamJob(stores, jobId, reason, options.explicitMembership?.() && !shared ? by().id : undefined)
            },
          },
        } : {}),
        nodes: stewardNodes(stores, by, stewardName({ identity: shared ? 'space' : 'personal' }), options.nodeRuntime),
        onChat: (req, listener) => stores.chat.subscribe(stewardId(req), listener),
        postToLead: async (req, message) => {
          try {
            requireRole(stores, by(), 'member', '转达 Lead')
          } catch {
            throw new StewardError(403, '转达 Lead 需要成员权限，请联系管理员')
          }
          if (!options.onLeadMention)
            throw new StewardError(503, 'Lead 执行器尚未接入，请联系管理员接入后再转达')
          const posted = await stores.chat.post(stewardId(req), {
            author: stewardActor,
            kind: 'text',
            text: message,
            mentions: ['lead'],
          })
          void Promise.resolve()
            .then(() => options.onLeadMention!(stores.projectDir, req, posted))
            .catch(async (error: unknown) => {
              await stores.chat.post(req, {
                author: { type: 'agent', role: 'lead', harness: 'steward' },
                kind: 'text',
                replyTo: posted.id,
                receipt: { status: 'refused' },
                text: `Lead 执行失败，请重试：${String(error)}`,
              })
            })
          return posted.id
        },
      }
    },
    serverCommands: shared ? undefined : options.serverCommands ?? createServerCommandRegistry(options),
    applyWorkflowEdits: applyEdits,
  }
}
function prefs(value: Record<string, unknown>): StewardPrefs {
  if (
    !['confirm', 'auto-low'].includes(String(value.trust)) ||
    !Array.isArray(value.digestTimes) ||
    value.digestTimes.some((v) => typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v))
  )
    throw new HttpError(400, '信任档位或汇报时间不合法，请重新选择')
  for (const key of ['watchedSpaces', 'mutedSpaces'])
    if (
      value[key] !== undefined &&
      (!Array.isArray(value[key]) || (value[key] as unknown[]).some((v) => typeof v !== 'string'))
    )
      throw new HttpError(400, '空间列表格式错误，请重新选择')
  if (value.quietHours !== undefined) {
    const q = value.quietHours as { from?: string; to?: string }
    if (
      !q ||
      ![q.from, q.to].every((v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v))
    )
      throw new HttpError(400, '免打扰时间不合法，请使用 HH:MM')
  }
  if (value.defaultSpace !== undefined) stewardId(text(value.defaultSpace, '默认空间'))
  if (
    value.harness !== undefined &&
    (!value.harness ||
      typeof value.harness !== 'object' ||
      typeof (value.harness as { harness?: unknown }).harness !== 'string')
  )
    throw new HttpError(400, '模型配置格式错误，请重新选择')
  return value as unknown as StewardPrefs
}
export function registerStewardRoutes(
  router:
    | { add(method: string, path: string, handler: Handler): void }
    | ((method: string, path: string, handler: Handler) => void),
  deps: StewardDeps | StewardRouteDeps,
) {
  const add = typeof router === 'function' ? router : router.add.bind(router)
  const mcp = new StewardMcp()
  add('POST', '/api/steward/mcp', mcp.handle)
  const agents = new Map<string, StewardAgent>(),
    schedulers = new Map<string, ReturnType<typeof startDigestScheduler>>()
  const connections =
    'connections' in deps ? (deps.connections ?? new Set<() => void>()) : new Set<() => void>()
  let closed = false
  const turnActor = new AsyncLocalStorage<string>()
  const actingUser = () => {
    const id = turnActor.getStore()
    if (!id) throw new StewardError(403, '找不到本轮总管的操作者')
    return id
  }
  const runAs = <T>(id: string, fn: () => Promise<T>) => turnActor.run(stewardUserId(id), fn)
  const ensureAgent = (id: string, shared?: ProjectStores) => {
    const key = shared ? `space/${shared.projectDir}` : id
    let agent = agents.get(key)
    if (!agent) {
      if (agents.size >= 128)
        throw new HttpError(429, '管家活跃用户已达上限，请稍后重试或联系管理员')
      agent = new StewardAgent('dataDir' in deps ? deps : createStewardDeps(deps, id, shared ? { stores: shared, actingUser, runAs } : undefined), id)
      if (!('dataDir' in deps)) {
        const base = stewardRuntime(agent.deps, id, mcp, deps.mcpUrl ?? (() => { throw new StewardError(503, 'MCP 地址尚未就绪，请稍后重试') }), undefined, deps.bridge)
        const devices = !shared && deps.accountDevices ? deviceSessions(deps.accountDevices, id, agent.store) : undefined
        Object.assign(agent.deps, base, {
          resolveRuntime: async (prefs: StewardPrefs, runtime?: import('@meshonal/core').StewardRuntime) => {
            if (!runtime?.device) return base.resolveRuntime!(prefs, runtime)
            if (!devices) throw new StewardError(400, shared ? '总管不能用个人设备，请到管家里和设备对话' : '这个 Hub 没有开启账号设备')
            return devices(runtime)
          },
        } satisfies Pick<StewardDeps, 'resolveRuntime'>)
      }
      agents.set(key, agent)
      if (shared) return agent
      const current = agent
      schedulers.set(
        id,
        startDigestScheduler(
          current.deps,
          () => [current.store],
          (error) => {
            void current.store
              .append('scheduler-errors.jsonl', {
                at: new Date().toISOString(),
                error: String(error),
              })
              .catch(() => {})
          },
        ),
      )
    }
    return agent
  }
  const get = async (ctx: RequestContext, shared = false) => {
    const by = actor(ctx.request, ctx.stores)
    if (by.type !== 'human') throw new HttpError(403, '管家需要用户身份')
    const agent = ensureAgent(shared ? 'space-steward' : stewardUserId(by.id), shared ? ctx.stores : undefined)
    if (!shared && 'resolveChat' in deps && deps.resolveChat)
      agent.deps.chat = await deps.resolveChat(await agent.store.prefs(), by.id)
    return { agent, by, shared, store: agent.store }
  }
  const ready = (async () => {
    const root = dirname(
      ('dataDir' in deps ? deps : createStewardDeps(deps, 'steward-discovery')).dataDir(
        'steward-discovery',
      ),
    )
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (closed) return
      if (!entry.isDirectory()) continue
      if (agents.size >= 128) break
      // 一个用户的历史会话损坏不能让其他用户和所有共享空间一起 404。
      await ensureAgent(stewardUserId(entry.name)).ready.catch(() => undefined)
    }
  })()
  void ready.catch(() => {})
  const route = (
    method: string,
    path: string,
    handler: (ctx: RequestContext, service: Awaited<ReturnType<typeof get>>) => Promise<unknown>,
  ) => {
    const invoke = async (ctx: RequestContext, shared = false) => {
      try {
        validateWriteRequest(ctx.request)
        await ready
        const service = await get(ctx, shared)
        await service.agent.ready
        return await handler(ctx, service)
      } catch (error) {
        if (error instanceof StewardError) throw new HttpError(error.status, error.message)
        throw error
      }
    }
    add(method, `/api/steward${path}`, (ctx) => invoke(ctx))
    if ('dataDir' in deps) return
    add(method, `/api/space/steward${path}`, async (ctx) => {
      const stores = await openProject(ctx.stores.projectDir)
      const role = method === 'GET' ? 'viewer' : ['/prefs', '/profile'].includes(path) ? 'owner' : 'member'
      authorize(ctx.request, stores, role, '访问总管')
      const by = actor(ctx.request, stores)
      if (by.type !== 'human') throw new HttpError(403, '总管需要成员身份')
      ctx.response.setHeader('cache-control', 'private, no-store')
      return turnActor.run(stewardUserId(by.id), () => invoke({ ...ctx, stores }, true))
    })
  }
  route('POST', '/delegations/:messageId/resend', async ({ params, request }, { agent }) => agent.tools.delegations.resend(params.messageId!, text((await body(request)).reason, 'reason')))
  route('GET', '/find', async ({ url }, { agent, store }) => {
    const params = url.searchParams
    const input = findInput({ q: params.get('q'), types: params.has('types') ? params.get('types')!.split(',') : undefined, spaceId: params.get('spaceId') ?? params.get('space') ?? undefined, limit: params.has('limit') ? Number(params.get('limit')) : undefined })
    return findEntities(agent.deps, input, await store.prefs())
  })
  route('GET', '/picks', async ({ url }, { agent, store }) => ({
    items: await stewardPicks(agent.deps, await store.prefs(), findLimit(url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined, 6)),
  }))
  route('GET', '/threads', async ({ url }, { store }) =>
    store.threads(url.searchParams.get('q') ?? url.searchParams.get('search') ?? '', url.searchParams.get('archived') === '1'),
  )
  route('GET', '/runtime-choices', async (_, { agent, store }) => agent.deps.runtimeChoices?.(await store.prefs()) ?? [])
  route('GET', '/threads/:id/messages/:message/device-receipt', async ({ params, response, url }, { store, by, shared }) => {
    if (shared || !('accountDevices' in deps) || !deps.accountDevices) throw new HttpError(404, '当前会话没有个人设备回执')
    response.setHeader('cache-control', 'private, no-store')
    const thread = await store.thread(params.id!)
    const message = (await store.messages(thread.id)).find((m) => m.id === params.message && m.role === 'steward')
    if (!message || !thread.runtime?.device) throw new HttpError(404, '未找到设备回复')
    const owner = stewardUserId(by.id)
    const id = deviceJobId(thread.id, message.id)
    const job = (await teamHub.teamJobs(deps.accountDevices.hub(owner), owner)).find((j) => j.id === id && j.nodeId === thread.runtime!.device)
    if (!job) return { status: 'unknown' }
    const diff = job.workspace === 'worktree' && job.status === 'succeeded' ? job.gitDiff : undefined
    return {
      status: job.status, workspace: job.workspace, changedFiles: job.changedFiles ?? [], patchBytes: diff ? Buffer.byteLength(diff) : 0,
      ...(diff && url.searchParams.get('patch') === '1' ? { patch: diff } : {}),
    }
  })
  route('GET', '/threads/:id/handoffs', async ({ params, response }, { agent, shared }) => {
    if (shared) throw new HttpError(403, '交接记录仅限个人会话')
    response.setHeader('cache-control', 'private, no-store')
    return { items: await listHandoffs(agent, params.id!) }
  })
  route('POST', '/threads/:id/handoffs', async ({ params, request, response }, { agent, shared }) => {
    if (shared) throw new HttpError(403, '交接记录仅限个人会话')
    response.setHeader('cache-control', 'private, no-store')
    return { item: await addHandoff(agent, params.id!, await body(request, false, 4096)) }
  })
  route('PATCH', '/threads/:id', async ({ request, params }, { agent, store }) => {
    const thread = await store.thread(params.id!)
    const patch = await body(request)
    // 设备会话续的是设备上那个 Agent 的原会话（docs/design/46 §6），中途换设备、Agent 或目录接不上
    if (patch.runtime !== undefined && (thread.runtime?.device || (patch.runtime && typeof patch.runtime === 'object' && 'device' in patch.runtime)))
      throw new HttpError(409, '设备会话的运行设置已固定；要换设备、Agent、目录、模型或思考强度，请开新会话')
    await validateStewardRuntime(patch.runtime, agent.deps, store)
    return store.patchThread(params.id!, patch as import('@meshonal/core').StewardThreadPatch)
  })
  route('DELETE', '/threads/:id', async ({ response, params }, { store, shared }) => {
    if (shared) await store.deleteThread(params.id!)
    else await deleteThreadAndHandoffs(store, params.id!)
    response.writeHead(204).end()
    return STREAMING
  })
  const notifyTurn = (userId: string, thread: import('@meshonal/core').StewardThread, done: Promise<import('@meshonal/core').StewardMessage>) => {
    if (!('onMobileNotify' in deps) || !deps.onMobileNotify) return
    const emit = deps.onMobileNotify
    const label = thread.runtime?.device ? '设备 Agent' : '个人管家'
    void done.then((reply) => {
      if (closed || reply.status === 'stopped') return
      if (reply.status === 'error') {
        void Promise.resolve(emit(userId, { kind: 'reply_error', threadId: thread.id, title: label, body: '本轮回复未完成，打开查看原因' })).catch(() => undefined)
        return
      }
      if (reply.proposalIds?.length) {
        void Promise.resolve(emit(userId, {
          kind: 'proposal_pending',
          threadId: thread.id,
          title: '有新的管家提案待确认',
          body: '打开查看并决定是否批准',
          proposalId: reply.proposalIds[0],
        })).catch(() => undefined)
        return
      }
      void Promise.resolve(emit(userId, {
        kind: 'reply_done',
        threadId: thread.id,
        title: label,
        body: '有新回复，打开查看',
      })).catch(() => undefined)
    }).catch(() => undefined)
  }
  route('POST', '/threads', async ({ request }, { agent, by, shared, store }) => {
    const input = (await body(request)) as unknown as StewardPostRequest
    return handoffRequest(store.dir, by.id, 'thread', request.headers['idempotency-key'], input, async () => {
      const result = await agent.post(input)
      if (!shared) notifyTurn(stewardUserId(by.id), result.thread, result.done)
      return { thread: result.thread, message: result.message }
    }, ({ thread, message }) => ({ id: thread.id, messageId: message.id }), async ({ id, messageId }) => {
      const thread = await store.thread(id)
      const message = (await store.messages(id)).find((m) => m.id === messageId)
      if (!message) throw new HttpError(409, '原会话消息已不可用，未再次发送')
      return { thread, message }
    })
  })
  route('GET', '/threads/:id', async ({ params }, { store }) => ({
    thread: await store.thread(params.id!),
    messages: await store.messages(params.id!),
    proposals: (await store.list<import('@meshonal/core').Proposal>('proposals')).filter(
      (p) => p.threadId === params.id,
    ),
  }))
  route(
    'POST',
    '/threads/:id/messages',
    async ({ request, params }, { agent, by, shared }) => {
      const result = await agent.post((await body(request)) as unknown as StewardPostRequest, params.id!)
      if (!shared) notifyTurn(stewardUserId(by.id), result.thread, result.done)
      return result.message
    },
  )
  route('POST', '/threads/:id/stop', async ({ params }, { agent, store }) => {
    await store.thread(params.id!)
    return { stopped: agent.stop(params.id!) }
  })
  route('GET', '/threads/:id/stream', async ({ response, params }, { store }) => {
    await store.thread(params.id!)
    liveStream<StewardStreamEvent>(response, connections, (send, fail) => {
      const buffered: StewardStreamEvent[] = []
      let replaying = true
      const off = store.onThread(params.id!, (event) => {
        if (replaying) buffered.push(event)
        else send(event)
      })
      void store
        .messages(params.id!)
        .then((messages) => {
          for (const message of messages) {
            send({ type: 'message', message })
            if (message.role === 'steward' && message.status !== 'streaming')
              send({ type: 'done', messageId: message.id })
          }
          replaying = false
          for (const event of buffered) send(event)
        })
        .catch(fail)
      return off
    })
    return STREAMING
  })
  route('POST', '/messages/:id/feedback', async ({ request, params }, { agent }) => {
    const input = await body(request)
    return agent.feedback(
      stewardId(params.id!),
      input.rating as 'up' | 'down',
      input.reason === undefined ? undefined : text(input.reason, '反馈原因'),
    )
  })
  route('GET', '/proposals', async ({ url }, { store }) =>
    (await store.list<import('@meshonal/core').Proposal>('proposals')).filter(
      (p) => !url.searchParams.get('status') || p.status === url.searchParams.get('status'),
    ),
  )
  route('POST', '/proposals/:id/approve', async ({ stores, request, params }, { agent, by }) => {
    const proposal = await agent.proposals.approve(
      params.id!,
      (await body(request)) as unknown as ProposalDecisionRequest,
      by,
    )
    // 提案改动了流水线、技能或角色档案时，联动变更回归钩子（失败不影响提案批准）
    for (const step of proposal.steps) {
      const targetSpace = (step.spaceId && 'registry' in deps && deps.registry?.get(step.spaceId)) || stores
      if (!targetSpace) continue
      let targetKind: 'workflow' | 'skill' | 'role' | undefined
      let targetId = ''
      if (step.kind === 'workflow') {
        targetKind = 'workflow'
        targetId = step.workflowId
      } else if (step.kind === 'file') {
        const skillMatch = /^skills\/([^/]+)\//.exec(step.path)
        const roleMatch = /^agents\/([^/]+)\.md$/.exec(step.path)
        if (skillMatch) { targetKind = 'skill'; targetId = skillMatch[1]! }
        else if (roleMatch) { targetKind = 'role'; targetId = roleMatch[1]! }
      } else if (step.kind === 'command' && /^workflow\./.test(step.commandId)) {
        targetKind = 'workflow'
        targetId = String(step.input.workflowId ?? step.input.id ?? '*')
      }
      if (!targetKind || !targetId) continue
      await notifyEvalChange(targetSpace, undefined, {
        targetKind,
        targetId,
        actor: actorLabel(by),
        reason: `采纳${stewardName(agent.deps)}提案：${proposal.title}`,
        summary: `${stewardName(agent.deps)}提案 ${proposal.id} 修改了 ${targetKind}:${targetId}`,
      }).catch(() => {})
    }
    // 批准是这一轮对话的继续：执行结果回到会话，管家接着做下一步（响应前会话已标成回复中）
    await agent.resume(proposal)
    return proposal
  })
  for (const action of ['reject', 'undo'] as const)
    route('POST', `/proposals/:id/${action}`, async ({ request, params }, { agent, by }) => {
      const input = await body(request, true)
      return agent.proposals[action](
        params.id!,
        by,
        input.reason === undefined ? undefined : text(input.reason, '原因'),
      )
    })
  route('GET', '/risks', async ({ url }, { agent, store }) =>
    (await refreshRisks(agent.deps, store)).filter(
      (risk) =>
        (!url.searchParams.get('space') || risk.spaceId === url.searchParams.get('space')) &&
        (!url.searchParams.get('state') || risk.state === url.searchParams.get('state')),
    ),
  )
  route('POST', '/risks/:key/state', async ({ request, params }, { agent, store }) =>
    setRiskState(
      agent.deps,
      store,
      params.key!,
      (await body(request)) as unknown as RiskStateRequest,
    ),
  )
  route('GET', '/digest', async ({ url }, { agent, store }) =>
    buildDigest(
      agent.deps,
      store,
      url.searchParams.get('since') ?? undefined,
      true,
      url.searchParams.get('peek') === '1',
      url.searchParams.get('space') ? stewardId(url.searchParams.get('space')!) : undefined,
    ),
  )
  route('GET', '/feed', async (_, { store }) => store.lines<StewardFeedItem>('feed.jsonl'))
  // 导轨角标只要一个数：整份动态能有几百 KB
  route('GET', '/unread', async (_, { store }) => ({ count: await unreadFeed(store) }))
  route('GET', '/prefs', async (_, { store, agent }) => {
    const value = await store.prefs()
    return agent.deps.actingUser ? { ...value, digestTimes: [] } : value
  })
  route('PUT', '/prefs', async ({ request }, { store, by, agent }) => {
    const input = prefs(await body(request))
    if (agent.deps.actingUser && input.digestTimes.length)
      throw new HttpError(400, '空间定时报告请在空间自动化中设置')
    await store.serial(async () => {
      await store.write('prefs.json', input)
      await store.append('audit.jsonl', {
        actor: by,
        at: new Date().toISOString(),
        reason: `用户修改${stewardName(agent.deps)}偏好`,
        action: 'prefs.update',
      })
    })
    return input
  })
  route('GET', '/profile', async (_, { store }) => ({ content: await store.text('profile.md') }))
  route('PUT', '/profile', async ({ request }, { store, by, agent }) => {
    const input = await body(request),
      content = text(input.content, '记忆内容', true)
    await store.serial(async () => {
      await store.writeText('profile.md', content)
      await store.append('audit.jsonl', {
        actor: by,
        at: new Date().toISOString(),
        reason: `用户编辑${stewardName(agent.deps)}记忆`,
        action: 'profile.write',
      })
    })
    return { content }
  })
  route('GET', '/suggestions', async ({ url }, { agent }) =>
    stewardSuggestions(
      agent.deps,
      url.searchParams.get('page') ?? 'overview',
      url.searchParams.get('space') ?? undefined,
      url.searchParams.get('id') ?? undefined,
    ),
  )
  async function loadOrRebuildTrace(agent: StewardAgent, store: StewardAgent['store'], messageId: string) {
    const existing = await agent.getTrace(messageId)
    if (existing) return existing
    for (const thread of await store.threads('', null)) {
      const msgs = await store.messages(thread.id)
      const idx = msgs.findIndex((item) => item.id === messageId)
      if (idx === -1) continue
      const msg = msgs[idx]!
      const prevUser = msgs.slice(0, idx).reverse().find((item) => item.role === 'user')
      return fromStewardMessage(msg, { userText: prevUser?.text })
    }
    return undefined
  }
  route('GET', '/messages/:id/trace', async ({ params, url }, { agent, store }) => {
    const trace = await loadOrRebuildTrace(agent, store, stewardId(params.id!))
    if (!trace) throw new HttpError(404, `消息轨迹不存在：${params.id}`)
    return url.searchParams.get('format') === 'otel' ? { traceId: trace.traceId, spans: exportOtelSpans(trace) } : trace
  })
  route('POST', '/messages/:id/export-case', async ({ stores, params, request }, { agent, store, by, shared }) => {
    const input = await body(request, true)
    const msgId = stewardId(params.id!)
    const trace = await loadOrRebuildTrace(agent, store, msgId)
    if (!trace) throw new HttpError(404, `消息轨迹不存在：${params.id}`)
    const targetId = input.spaceId === undefined && shared ? spaceId(stores) : safeId(text(input.spaceId, '目标空间 ID'))
    if (shared && targetId !== spaceId(stores)) throw new HttpError(403, '仅能导出到当前空间')
    const candidate = ('registry' in deps && deps.registry?.get(targetId)) || (stores && spaceId(stores) === targetId ? stores : undefined)
    if (!candidate) throw new HttpError(404, '目标空间不存在')
    const targetSpace = await openProject(candidate.projectDir)
    if (targetSpace.projectDir !== candidate.projectDir || spaceId(targetSpace) !== targetId) throw new HttpError(404, '目标空间已变化')
    // 使用读取私人轨迹的同一身份；不能重新从目的空间推断本机 owner。
    if (by.type !== 'human' || by.id === 'web' || !targetSpace.config.members?.some(member => member.id === by.id && member.role !== 'viewer')) throw new HttpError(403, '需要目标空间的成员写权限')
    requireRole(targetSpace, by, 'member', '写入目标空间回归用例')
    const suiteId = safeId(typeof input.suiteId === 'string' && input.suiteId.trim() ? input.suiteId.trim() : 'steward-regressions')
    const caseId = typeof input.caseId === 'string' && input.caseId.trim() ? safeId(input.caseId.trim()) : `stw-${msgId.slice(-10)}`
    const userText = typeof trace.input === 'object' && trace.input && 'text' in (trace.input as Record<string, unknown>)
      ? String((trace.input as Record<string, unknown>).text ?? '')
      : ''
    const title = typeof input.title === 'string' && input.title.trim()
      ? input.title.trim()
      : userText ? `管家回归：${userText.slice(0, 36)}` : `管家回归：${msgId}`
    const difficulty = (typeof input.difficulty === 'string' && ['P0', 'P1', 'edge', 'adversarial'].includes(input.difficulty) ? input.difficulty : 'P0') as EvalCaseDifficulty
    const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : ['steward', 'feedback']
    const evalCase = traceToSuiteCase(trace, {
      id: caseId,
      title,
      difficulty,
      tags,
      note: typeof input.note === 'string' ? input.note : undefined,
      input: { text: userText || title, messageId: msgId },
    })
    await ensureSuiteManifest(targetSpace, suiteId, {
      title: suiteId === 'steward-regressions' ? '管家点踩回归集' : suiteId,
      kind: 'steward',
      description: '由线上管家对话与点踩反馈一键沉淀的回归评测集',
      config: { offline: false },
      bindings: [{ kind: 'steward', targetId: '*', mode: 'advise' }],
    })
    await appendSuiteCaseJsonl(join(suitesRoot(targetSpace), suiteId, 'cases.jsonl'), evalCase)
    return { suiteId, evalCase }
  })
  route('GET', '/metrics', async (_, { agent, store }) => productMetrics(agent.deps, store))
  route('POST', '/events', async ({ request, response }, { agent, store }) => {
    await recordProductEvent(agent.deps, store, (await body(request)) as unknown as ProductEvent)
    response.writeHead(204)
    response.end()
    return STREAMING
  })
  route('GET', '/memory', async (_, { store }) => readStewardMemory(store))
  route('POST', '/threads/:id/handover', async ({ params }, { agent }) => agent.handover(stewardId(params.id!)))
  route('POST', '/dream', async ({ stores, request }, { agent }) => {
    const input = await body(request, true)
    return agent.dream({
      stores,
      hygiene: typeof input.hygiene === 'boolean' ? input.hygiene : true,
      force: input.force !== false,
      reason: 'manual',
    })
  })
  route('GET', '/stream', async ({ response }, { store }) => {
    liveStream<StewardFeedItem>(response, connections, (send, fail) => {
      const off = store.onFeed(send)
      void unreadFeed(store)
        .then((count) => send({ type: 'unread', at: new Date().toISOString(), count }))
        .catch(fail)
      return off
    })
    return STREAMING
  })
  const requestReview = async (stores: ProjectStores, input: LeadStewardReview) => {
    const fresh = await openProject(stores.projectDir)
    const id = spaceId(fresh), { requirementId, leadRunId } = input
    const original = (await fresh.chat.list(requirementId)).find(message => message.id === input.request.id)
    if (original?.author.type !== 'human') throw new HttpError(403, '总管复核需要需求群内的真人请求')
    requireRole(fresh, original.author, 'member', '请求总管复核')
    const lead = await fresh.runs.get(leadRunId)
    if (lead?.workflowId !== 'lead' || lead.requirementId !== requirementId || lead.origin?.messageId !== original.id || lead.origin.by.type !== 'human' || lead.origin.by.id !== original.author.id || lead.status !== 'succeeded') throw new HttpError(409, '转交必须来自同一需求的已完成 Lead 回合')
    if (input.runId && (await fresh.runs.get(input.runId))?.requirementId !== requirementId) throw new HttpError(403, '总管复核不能读取其他需求的运行')
    if (!(await fresh.workspaces.getRequirement(requirementId))) throw new HttpError(404, '需求不存在')
    await ready
    return turnActor.run(original.author.id, async () => {
      const agent = ensureAgent('space-steward', fresh)
      const context: import('@meshonal/core').StewardContextRef[] = [{ type: 'requirement', spaceId: id, id: requirementId, label: requirementId }]
      if (input.runId) context.push({ type: 'run', spaceId: id, id: input.runId, label: input.runId })
      const review = await agent.post({ text: `Lead 转交 · ${requirementId}\n${input.text}`, context }, undefined, { spaceId: id, requirementId, runId: input.runId })
      void review.done.then(result => fresh.chat.post(requirementId, {
        author: stewardActor, kind: 'text', replyTo: original.id, refs: { runId: input.runId ?? leadRunId },
        text: result.status === 'done' && result.text.trim() ? `总管只读复核：\n${result.text.slice(0, 4000)}` : `总管未完成复核：${result.error ?? '未返回结果，请到总管会话查看'}`,
      })).catch(() => undefined)
    })
  }
  return {
    agents,
    ready,
    requestReview,
    async close() {
      closed = true
      for (const scheduler of schedulers.values()) scheduler.close()
      await ready.catch(() => {})
      await Promise.allSettled([...agents.values()].map((agent) => agent.drain()))
      mcp.close()
      for (const agent of agents.values()) agent.close()
      for (const close of connections) close()
    },
  }
}
