import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { githubChannel } from './github-channel.js'
import { GitForgeCliManager } from './gitforge-cli.js'
import { githubConfig, githubCallbackPath } from './github-wire.js'
import { createFeishuRuntime, feishuAppFromEnv, feishuCallbackPath } from './feishu-runtime.js'
import { createProviderBridge } from '@meshonal/harness'
export { ModelCatalog } from './model-catalog.js'
export { createRuntimeModelCatalog } from './runtime-catalog.js'
export { harnessAvailability, clearHarnessAvailability } from './harness-availability.js'
import { AutomationRuntime } from './automation-runtime.js'
import type { RuntimeCallbacks } from './runtime-routes.js'
import { startMaintenance } from './maintenance.js'
import { createServer as httpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { openProject, StewardStore, StewardError, stewardUserId, type AttentionItem } from '@meshonal/core'
import { createRouter } from './router.js'
import { knowledgeRisks } from '@meshonal/knowledge'
import { attachKnowledge, stewardModel } from './knowledge-runtime.js'
import { registerStewardRoutes, createStewardDeps } from './steward-routes.js'
import { createServerCommandRegistry, listSpaces, serverInfo } from './space-admin.js'
import { serverCrudRoutes } from './crud-routes.js'
import type { Handler } from './routes.js'
import { attachCrudServices, discoverSpaces, spaceSummary, spaceId } from './space.js'
import type { LeadMention } from './space-routes.js'
import type { CatalogCallbacks } from './catalog.js'
import { actor, assertApiIdentity, authorize, decode, localRequest, relativePath, requireExplicitMembership, routeRole, validateWriteRequest, fail, HttpError, json } from './http.js'
import { attachNodeTerminalWs, closeAllNodeTerminals } from './node-terminal-runtime.js'
import { acceptWebSocket, rejectUpgrade } from './ws-server.js'
import { FeishuBindings } from './feishu-bindings.js'
import { createAuthHttp } from './identity/http.js'
import { loginProvidersFromEnv } from './identity/providers.js'
import { IdentityService } from './identity/service.js'
import { createLoginSetup, publicLoginOrigin } from './identity/setup.js'
export { readSetupCodeFile, type SetupCodeRecord } from './identity/setup.js'
import { routes, STREAMING } from './routes.js'
import { createPreviewServer } from './preview.js'
import { attachLessons } from './commands.js'
import type { M3Callbacks } from './m3-routes.js'
import type { GoalCallbacks } from './goal-routes.js'
import { staticFile } from './static.js'
import { TEAM_WORKER_PATH, teamWorkerApi } from './team-hub-http.js'
import { createLinkBundleProvider } from './link-bundle.js'
import { LINK_HARNESSES, TeamAdmissions } from './team-admissions.js'
import { AccountDevices, isAccountScope } from './account-devices.js'
import { accountDeviceRoutes } from './account-device-routes.js'
import { MobileAuthService, readMobileBearer, type MobileSessionRecord } from './mobile-auth.js'
import { createMobileHttp } from './mobile-http.js'
import { createMobilePushDispatcher } from './mobile-push.js'
import { LocalDeviceManager, type LocalWorkerLaunchOptions, type LocalWorkerRunner } from './local-device.js'
import { SshDeviceManager } from './team-ssh.js'
export { LINK_HARNESSES }
export { LocalDeviceManager, type LocalWorkerLaunchOptions, type LocalWorkerRunner } from './local-device.js'
export { SshDeviceManager, buildRemoteSshScript, buildSshArgs } from './team-ssh.js'
export { runTeamWorker } from './team-workflow.js'
export { createRemoteHarnessResolver } from './remote-harness.js'
export { cancelTeamJob, enqueueTeamJob, matchTeamNodes, teamJobs, teamNodes, teamPresence } from './team-hub.js'

export interface ServerOptions extends CatalogCallbacks, M3Callbacks, RuntimeCallbacks, GoalCallbacks {
  onSpaceLoad?: (stores: import('@meshonal/core').ProjectStores) => Promise<void>
  onSpaceUnload?: (projectDir: string) => Promise<void>
  githubFetch?: typeof fetch
  feishuFetch?: typeof fetch
  automationFetch?: typeof fetch
  /** 内置登录调用 GitHub / 飞书 / OIDC 等登录方时用（测试注入） */
  authFetch?: typeof fetch
  /** 手机端可选推送派发用（测试注入） */
  mobilePushFetch?: typeof fetch
  projectDir?: string
  spacesDir?: string
  onLeadMention?: LeadMention
  onSpaceLeadMention?: (projectDir: string, requirementId: string, message: Parameters<LeadMention>[1]) => void | Promise<void>
  onSpaceAnswer?: (projectDir: string, item: AttentionItem) => void | Promise<void>
  port?: number
  host?: string
  webDir?: string
  onAnswer?: (item: AttentionItem) => void | Promise<void>
  /** 由 CLI serve 注入：进程内直接运行宿主机本机设备 Worker，免去下载 meshonal-link.mjs 与配对码。 */
  runLocalWorker?: LocalWorkerRunner
  /** 本机 serve 模式首次启动时，若默认账号尚未配置过设备，自动接入本机。 */
  autoLocalDevice?: boolean
  /** SSH 托管直连的进程启动器覆盖（测试注入）。 */
  sshSpawn?: typeof import('node:child_process').spawn
}

export interface RunningServer {
  url: string
  close(): Promise<void>
  requestStewardReview?(dir: string, input: import('@meshonal/core').LeadStewardReview): Promise<void>
}

export async function createServer(options: ServerOptions): Promise<RunningServer> {
  if (options.spacesDir && options.projectDir) throw new Error('projectDir 与 spacesDir 不能同时指定')
  let spaces = options.spacesDir ? await discoverSpaces(options.spacesDir) : [await openProject(options.projectDir ?? process.cwd())]
  for (const space of spaces) await options.onSpaceLoad?.(space)
  const host = options.host ?? '127.0.0.1'
  const gatewayToken = process.env.MESHONAL_IDENTITY_GATEWAY_TOKEN?.trim() || undefined
  const byId = new Map(spaces.map((space) => [spaceId(space), space]))
  const rememberStores = (stores: import('@meshonal/core').ProjectStores) => {
    const index = spaces.findIndex(space => space.projectDir === stores.projectDir)
    if (index !== -1) { spaces[index] = stores; byId.set(spaceId(stores), stores) }
  }
  const connections = new Set<() => void>()
  let automationUrl = ''
  const automations = new Map<string, Promise<AutomationRuntime>>()
  const automationRuntime = (stores: import('@meshonal/core').ProjectStores): Promise<AutomationRuntime> => {
    rememberStores(stores)
    let pending = automations.get(stores.projectDir)
    if (!pending) {
      const runtime = new AutomationRuntime(stores.projectDir, { ...options, publicUrl: automationUrl, multiSpace: !!options.spacesDir, fetch: options.automationFetch,
        getStores: () => spaces.find(space => space.projectDir === stores.projectDir) ?? stores,
        onError: () => { process.stderr.write('自动化维护失败，请检查空间配置与文件权限后重试\n') } })
      pending = runtime.start().then(() => runtime).catch(async error => { automations.delete(stores.projectDir); await runtime.close(); throw error })
      automations.set(stores.projectDir, pending)
    }
    return pending
  }
  const bridge = options.bridge ?? createProviderBridge()
  const preview = createPreviewServer(options.host ?? '127.0.0.1')
  const feishuRoot = options.spacesDir ? resolve(options.spacesDir, '.meshonal-feishu') : resolve(spaces[0]!.meshonalDir, 'runs', '.feishu-hub')
  const feishuApp = feishuAppFromEnv(process.env)
  const feishu = createFeishuRuntime(feishuRoot, feishuApp, () => spaces, options, options.feishuFetch)
  const githubQueue = options.spacesDir ? resolve(options.spacesDir, '.meshonal-github') : resolve(spaces[0]!.meshonalDir, 'runs', '.github-channel')
  const github = githubChannel(githubQueue, githubConfig(process.env), () => spaces, options, options.githubFetch)
  const gitForges = new GitForgeCliManager(() => spaces, options)
  const teamRoot = options.spacesDir ? resolve(options.spacesDir, '.meshonal-team-link') : resolve(spaces[0]!.meshonalDir, 'runs', '.team-link')
  const teamAdmissions = new TeamAdmissions(teamRoot, process.env.MESHONAL_TEAM_NODES)
  const sshDevices = new SshDeviceManager(teamAdmissions, options.sshSpawn ? { spawnFn: options.sshSpawn } : {})
  const localDevices = new LocalDeviceManager(teamAdmissions, {
    runner: options.runLocalWorker,
    scriptPath: options.webDir ? join(options.webDir, 'downloads', 'meshonal-link.mjs') : undefined,
  })
  const spaceStores = async (id: string) => {
    if (Date.now() - refreshedAt > 2000) await refresh()
    const current = byId.get(id)
    if (!current) return undefined
    const fresh = await openProject(current.projectDir)
    return fresh.projectDir === current.projectDir && spaceId(fresh) === id ? fresh : undefined
  }
  const accountDevices = new AccountDevices(teamAdmissions, teamRoot, sshDevices, localDevices, id => spaceStores(id))
  const linkBundle = createLinkBundleProvider(options.webDir)
  // 模型目录要出外网：连不上时 10 秒才超时，关服务时直接取消，别让进程陪着等
  const stopping = new AbortController()
  const catalogFetch: typeof fetch = (input, init) => (options.catalogFetch ?? fetch)(input,
    { ...init, signal: init?.signal ? AbortSignal.any([init.signal, stopping.signal]) : stopping.signal })
  const routeOptions = { ...options, catalogFetch, bridge, automationRuntime, preview, feishu, teamAdmissions, sshDevices, linkBundle, accountDevices,
    labPersonalStore(request: import('node:http').IncomingMessage, id: string) {
      const by = actor(request, spaces[0])
      return by.type === 'human' && by.id === id ? userService(request).store : undefined
    },
  }
  const routers = new Map(spaces.map((space) => [spaceId(space), routes(connections,
    options.onSpaceAnswer ? (item) => options.onSpaceAnswer!(space.projectDir, item) : options.onAnswer, routeOptions,
    options.onSpaceLeadMention ? (id, message) => options.onSpaceLeadMention!(space.projectDir, id, message) : options.onLeadMention)]))
  let refreshedAt = Date.now()
  let refreshing: Promise<void> | undefined
  const refreshSpaces = async () => {
    refreshedAt = Date.now()
    const next = options.spacesDir ? await discoverSpaces(options.spacesDir) : await Promise.all(spaces.map(space => openProject(space.projectDir)))
    for (const space of next) if (!spaces.some(current => current.projectDir === space.projectDir)) await options.onSpaceLoad?.(space)
    for (const space of spaces) if (!next.some(current => current.projectDir === space.projectDir)) {
      const pending = automations.get(space.projectDir)
      if (pending) { await (await pending).close(); automations.delete(space.projectDir) }
      await options.onSpaceUnload?.(space.projectDir)
    }
    spaces = next
    byId.clear()
    for (const space of spaces) {
      byId.set(spaceId(space), space)
      if (!routers.has(spaceId(space))) routers.set(spaceId(space), routes(connections,
        options.onSpaceAnswer ? (item) => options.onSpaceAnswer!(space.projectDir, item) : options.onAnswer, routeOptions,
        options.onSpaceLeadMention ? (id, message) => options.onSpaceLeadMention!(space.projectDir, id, message) : options.onLeadMention))
    }
    for (const id of routers.keys()) if (!byId.has(id)) routers.delete(id)
  }
  const refresh = () => refreshing ??= refreshSpaces().finally(() => { refreshing = undefined })
  const workerApi = teamWorkerApi(teamAdmissions, async id => isAccountScope(id) ? accountDevices.scopeFor(id) : spaceStores(id), linkBundle)
  const admin = createRouter<Handler>()
  const modelSpaces = async () => (await Promise.all(spaces.map(space =>
    openProject(space.projectDir).catch(() => undefined)))).filter(space => space !== undefined)
  const adminDeps = { spacesDir: options.spacesDir, projectDir: options.projectDir, onChange: refresh }
  let stewardMcpUrl = ''
  const stewardOptions = { ...adminDeps, registry: byId, teamAdmissions, sshDevices, accountDevices, connections, mcpUrl: () => stewardMcpUrl, bridge,
    serverCommands: createServerCommandRegistry(adminDeps),
    prepareStores: async (stores: import('@meshonal/core').ProjectStores) => attachKnowledge(stores, options.spacesDir),
    commands: options.getCommands,
    nodeRuntime: options.resolveRuntime,
    onLeadMention: options.onSpaceLeadMention ?? (options.onLeadMention ? (_dir: string, id: string, message: Parameters<LeadMention>[1]) => options.onLeadMention!(id, message) : undefined),
    steward: { extraRisks: knowledgeRisks },
    explicitMembership: () => Boolean(gatewayToken || identity.enabled),
    resolveChat: async (prefs: import('@meshonal/core').StewardPrefs, id: string) => stewardModel((await modelSpaces()).filter(space =>
      space.config.members?.some(member => member.id === id) || (!gatewayToken && !identity.enabled && !space.config.members?.length)), prefs).chat,
  }
  // 内置登录（docs/design/44）：账号库是 Hub 级的，不属于某个空间
  const feishuBindings = new FeishuBindings(feishuRoot)
  const identityRoot = options.spacesDir ? resolve(options.spacesDir, '.meshonal-identity') : resolve(spaces[0]!.meshonalDir, 'runs', '.identity')
  const identity = new IdentityService({
    root: identityRoot,
    providers: loginProvidersFromEnv(process.env, options.authFetch),
    admins: process.env.MESHONAL_AUTH_ADMINS, allow: process.env.MESHONAL_AUTH_ALLOW, feishuBotAppId: feishuApp?.appId,
    directory: async () => Promise.all((await modelSpaces()).map(async space => ({ spaceId: spaceId(space), members: space.config.members ?? [],
      feishu: (await feishuBindings.get(spaceId(space)).catch(() => null))?.members }))),
  })
  await identity.load()
  const configuredUrl = process.env.MESHONAL_PUBLIC_URL?.trim().replace(/\/+$/, '') || undefined
  const publicUrl = publicLoginOrigin(configuredUrl) ?? configuredUrl
  const mobileAuth = new MobileAuthService({
    root: identityRoot,
    validateSession: (record) => {
      if (record.localDefault) {
        return !identity.enabled && !gatewayToken && spaces.every(space => !space.config.members?.length)
      }
      if (identity.enabled) {
        const account = identity.store.user(record.userId)
        return Boolean(account && !account.disabled)
      }
      return true
    },
  })
  await mobileAuth.load()
  const mobilePush = createMobilePushDispatcher({
    auth: mobileAuth,
    fetcher: options.mobilePushFetch,
    onError: () => { process.stderr.write('手机端推送发送失败，已跳过\n') },
  })
  const loginSetup = await createLoginSetup({ root: identityRoot, service: identity, publicUrl, env: process.env, local: localRequest,
    gateway: Boolean(gatewayToken), fetcher: options.authFetch, onEnable: () => { for (const close of connections) close() } })
  const auth = createAuthHttp({ service: identity, publicUrl, local: localRequest, onAccountDisabled: () => mobileAuth.closeInactiveStreams(), members: async id => {
    const space = byId.get(id)
    return space ? (await openProject(space.projectDir)).config.members ?? [] : undefined
  } })
  const mobile = createMobileHttp({
    service: mobileAuth,
    publicUrl,
    serverVersion: serverInfo(adminDeps).version,
    resolveOwner: (request) => {
      const currentMobile = mobile.session(request)
      if (currentMobile) return { userId: currentMobile.userId, localDefault: Boolean(currentMobile.localDefault) }
      const currentAuth = auth.session(request)
      if (currentAuth) return { userId: currentAuth.user.id, localDefault: false }
      const by = actor(request, spaces[0])
      if (by.type !== 'human') throw new HttpError(403, '需要用户身份')
      if (by.id === 'web') {
        if (identity.enabled || gatewayToken || spaces.some(space => Boolean(space.config.members?.length))) {
          throw new HttpError(403, '请先登录或选择真实成员后再配对手机')
        }
        return { userId: 'web', localDefault: true }
      }
      return { userId: stewardUserId(by.id), localDefault: false }
    },
    describeUser: (userId, localDefault) => {
      const account = identity.store.user(userId)
      if (account) return identity.publicUser(account)
      if (localDefault) return { id: userId, name: '本机用户', admin: true }
      for (const space of spaces) {
        const member = space.config.members?.find(item => item.id === userId)
        if (member) return { id: member.id, name: member.name || member.id, admin: member.role === 'owner' }
      }
      return { id: userId, name: userId }
    },
  })
  const userService = (request: import('node:http').IncomingMessage) => {
    const by = actor(request, spaces[0])
    if (by.type !== 'human') throw new HttpError(403, '管家需要用户身份')
    try {
      const deps = createStewardDeps(stewardOptions, by.id)
      return { deps, store: new StewardStore(deps.dataDir(by.id)) }
    } catch (error) {
      if (error instanceof StewardError) throw new HttpError(error.status, error.message)
      throw error
    }
  }
  const visibleTo = (request: import('node:http').IncomingMessage) => (stores: import('@meshonal/core').ProjectStores) => {
    try { authorize(request, stores, 'viewer', '读取空间'); return true } catch { return false }
  }
  const serverRead: Handler = async ({ request }) => {
    const { store } = userService(request)
    return { ...serverInfo(adminDeps), steward: stewardModel((await modelSpaces()).filter(visibleTo(request)), await store.prefs()).info }
  }
  const spacesRead: Handler = async ({ request, url }) => {
    const { store } = userService(request)
    const risks = Object.values(await store.read<Record<string, import('@meshonal/core').Risk>>('risks.json') ?? {})
    const visible = visibleTo(request)
    const items = url.searchParams.get('archived') === '1' ? await listSpaces(adminDeps, true, visible) : await Promise.all((await modelSpaces()).filter(visible).map(spaceSummary))
    return items.map(space => ({ ...space, risks: risks.filter(r => r.spaceId === space.id && r.state === 'open').length }))
  }
  admin.add('GET', '/api/identity', async ({ request, response }) => {
    response.setHeader('cache-control', 'private, no-store')
    const by = actor(request)
    const mobileSession = mobile.session(request)
    const account = auth.session(request)?.user ?? (mobileSession && !mobileSession.localDefault ? identity.store.user(mobileSession.userId) : undefined)
    // 'gateway' 表示身份由服务端确定（网关、内置登录或已配对手机会话），控制台不再提供身份切换
    return { mode: requireExplicitMembership(request) || Boolean(mobileSession) ? 'gateway' : 'local', id: by.type === 'human' ? by.id : undefined,
      ...(mobileSession ? { mobile: true } : {}),
      ...(account ? { account: identity.publicUser(account) } : {}) }
  })
  serverCrudRoutes(admin.add, adminDeps, { server: serverRead, spaces: spacesRead })
  // 我的设备（docs/design/46 §5）：和个人管家同一个身份
  const hostPlatform = process.platform === 'darwin' ? 'mac' as const : process.platform === 'linux' ? 'linux' as const : undefined
  const localDefaults = () => hostPlatform ? {
    hostname: hostname(),
    platform: hostPlatform,
    projectDir: spaces[0]?.projectDir,
    extraDirs: spaces.slice(1, 16).map(space => space.projectDir),
  } : undefined
  const canUseHost = (request: import('node:http').IncomingMessage) => {
    if (!identity.enabled && !gatewayToken) return true
    if (auth.session(request)?.user.admin) return true
    const m = mobile.session(request)
    return Boolean(m && (m.localDefault || identity.store.user(m.userId)?.admin))
  }
  accountDeviceRoutes(admin.add, accountDevices, request => {
    const by = actor(request, spaces[0])
    if (by.type !== 'human') throw new HttpError(403, '我的设备需要用户身份')
    return stewardUserId(by.id)
  }, async request => {
    const allowed = canUseHost(request)
    const defaults = localDefaults()
    const localSupported = Boolean(allowed && defaults && await localDevices.supported())
    return {
      canUseHost: allowed,
      ...(allowed && defaults ? { hostname: defaults.hostname, platform: defaults.platform, defaultProjectDir: defaults.projectDir } : {}),
      localSupported,
      canBrowseLocalDirs: localSupported && localDevices.supportsDirectoryPicker,
      sshSupported: allowed,
    }
  }, localDefaults, spaceStores)
  const steward = registerStewardRoutes(admin, {
    ...stewardOptions,
    onMobileNotify: (userId, event) => { void mobilePush.notify(userId, event) },
  })
  let closing = false
  const server = httpServer((request, response) => {
    void (async () => {
      if (closing) throw new HttpError(500, '服务正在关闭')
      let url: URL
      try { url = new URL(request.url ?? '/', 'http://localhost') } catch { throw new HttpError(400, 'URL 不合法') }
      if (url.pathname === githubCallbackPath) {
        await github.callback(request, response)
        return
      }
      if (url.pathname === feishuCallbackPath) {
        await feishu.callback(request, response)
        return
      }
      if (url.pathname === '/api/team-worker' || url.pathname.startsWith(TEAM_WORKER_PATH)) {
        await workerApi(request, response, url)
        return
      }
      response.setHeader('vary', 'Origin')
      if (request.headers.origin === 'http://localhost:5173') {
        response.setHeader('access-control-allow-origin', 'http://localhost:5173')
        response.setHeader('access-control-allow-methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS')
        response.setHeader('access-control-allow-headers', 'Content-Type, X-Meshonal-User, X-Meshonal-Reason, Idempotency-Key, Last-Event-ID')
      }
      if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return }
      if (await mobile.handlePublic(request, response, url)) return
      if (await loginSetup.handle(request, response, url) || await auth.handle(request, response, url)) return
      let mobileSession: MobileSessionRecord | undefined
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        // MCP 使用独立的当轮令牌，设备与外部回调也各自验证身份；手机端使用可吊销的 Bearer 会话令牌。
        if (url.pathname !== '/api/steward/mcp') {
          const queryUser = url.searchParams.get('user')?.trim()
          if (queryUser && !identity.enabled && !gatewayToken && localRequest(request) && !request.headers['x-meshonal-user']) {
            request.headers['x-meshonal-user'] = queryUser
          }
          const mobileToken = readMobileBearer(request)
          if (mobileToken) {
            response.setHeader('cache-control', 'private, no-store')
            mobileSession = mobileAuth.authenticate(mobileToken)
            if (!mobileSession) throw new HttpError(401, '手机会话已失效，请重新配对')
          }
          assertApiIdentity(
            request,
            host,
            gatewayToken,
            identity.enabled ? { user: auth.session(request)?.user.id } : undefined,
            mobileSession ? { user: mobileSession.userId, localDefault: mobileSession.localDefault } : undefined,
          )
        }
        if (Date.now() - refreshedAt > 2000) {
          await refresh()
          mobileAuth.closeInactiveStreams()
          if (mobileSession && !mobileAuth.authenticate(readMobileBearer(request))) {
            throw new HttpError(401, '手机会话已失效，请重新配对')
          }
        }
      }
      if (await mobile.handleAuthed(request, response, url)) return
      const sendResult = (result: unknown) => {
        if (result !== STREAMING) {
          json(response, result)
        } else if (mobileSession && !response.writableEnded && !response.destroyed) {
          const unwatch = mobileAuth.watchSessionStream(mobileSession.id, () => response.end())
          response.once('close', unwatch)
        }
      }
      const adminRoute = admin.match(request.method ?? 'GET', url.pathname)
      if (adminRoute) {
        validateWriteRequest(request)
        const result = await adminRoute.handler({ stores: spaces[0]!, request, response, url, params: adminRoute.params })
        sendResult(result)
        return
      }
      let selected = spaces[0]
      const prefix = /^\/api\/s\/([^/]+)(?=\/|$)/.exec(url.pathname)
      if (prefix) {
        let id: string
        try { id = decodeURIComponent(prefix[1]!) } catch { throw new HttpError(400, '空间 ID 编码不合法') }
        const found = byId.get(id)
        if (!found) throw new HttpError(404, '空间不存在')
        selected = found
        url.pathname = '/api' + url.pathname.slice(prefix[0].length)
      }
      const scopedAdmin = prefix && admin.match(request.method ?? 'GET', url.pathname)
      if (scopedAdmin && (url.pathname.startsWith('/api/steward/') || url.pathname.startsWith('/api/space/steward/'))) {
        validateWriteRequest(request)
        const fresh = await openProject(selected!.projectDir)
        authorize(request, fresh, request.method === 'GET' ? 'viewer' : 'member', '访问总管')
        const result = await scopedAdmin.handler({ stores: fresh, request, response, url, params: scopedAdmin.params })
        sendResult(result)
        return
      }
      const matched = selected && routers.get(spaceId(selected))?.match(request.method ?? 'GET', url.pathname)
      if (matched) {
        validateWriteRequest(request)
        // openProject 的 config 是快照，按请求重新打开，CLI 修改配置和文件后即可读到。
        const fresh = await openProject(selected!.projectDir)
        attachKnowledge(fresh, options.spacesDir)
        attachLessons(fresh)
        attachCrudServices(fresh)
        rememberStores(fresh)
        // 命令与路由预览有独立角色校验，但也不能信任历史配置里的匿名 owner。
        const by = actor(request, fresh)
        if (url.pathname !== '/api/me') authorize(request, fresh, 'viewer', '访问空间')
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method ?? '') && fresh.config.members?.length && by.type === 'human' && by.id === 'web') authorize(request, fresh)
        // 兜底：写操作至少 member；路由用 requires 声明了更高角色时按它校验，提示里写出真正需要的角色
        const declared = url.pathname === '/api/space/files' && url.searchParams.get('kind') === 'agent'
          ? { role: 'owner' as const, what: '编辑角色档案' }
          : routeRole(matched.handler) ?? (['runtime', 'agents', 'automations', 'channels'].some((part) => url.pathname === `/api/space/${part}` || url.pathname.startsWith(`/api/space/${part}/`)) || url.pathname.startsWith('/api/secrets/')
            ? { role: 'owner' as const, what: '修改空间设置' } : undefined)
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method ?? '') && !url.pathname.startsWith('/api/commands/') && !/^\/api\/requirements\/[^/]+\/route$/.test(url.pathname) && url.pathname !== '/api/route/preview') authorize(request, fresh, declared?.role, declared?.what)
        const result = await matched.handler({ stores: fresh, request, response, url, params: matched.params })
        if (url.pathname === '/api/space' && request.method === 'GET') {
          const { deps, store } = userService(request)
          const risks = Object.values(await store.read<Record<string, import('@meshonal/core').Risk>>('risks.json') ?? {})
          Object.assign(result as object, { risks: risks.filter(r => r.spaceId === spaceId(fresh) && r.state === 'open').length })
        }
        sendResult(result)
        return
      }
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) throw new HttpError(404, 'API 路由不存在')
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(404, '路由不存在')
      await staticFile(options.webDir, url.pathname, response, request.method === 'HEAD')
    })().catch((error: unknown) => fail(response, error))
  })
  server.on('upgrade', (request, socket, head) => {
    void (async () => {
      if (closing) { rejectUpgrade(socket, 503, 'Service Unavailable'); return }
      let url: URL
      try { url = new URL(request.url ?? '/', 'http://localhost') } catch { rejectUpgrade(socket, 400, 'Bad URL'); return }
      const match = /^\/api(?:\/s\/([^/]+))?\/runs\/([^/]+)\/nodes\/([^/]+)\/session\/terminal\/ws$/.exec(url.pathname)
      if (!match) { rejectUpgrade(socket, 404, 'Not Found'); return }
      const origin = request.headers.origin
      const hostHeader = request.headers.host ?? ''
      const allowedOrigin = !origin
        || origin === `http://${hostHeader}`
        || origin === `https://${hostHeader}`
        || origin === 'http://localhost:5173'
        || origin === 'http://127.0.0.1:5173'
      if (!allowedOrigin) { rejectUpgrade(socket, 403, 'Forbidden Origin'); return }
      const queryUser = url.searchParams.get('user')?.trim()
      if (queryUser && !identity.enabled && !gatewayToken && localRequest(request) && !request.headers['x-meshonal-user']) {
        request.headers['x-meshonal-user'] = queryUser
      }
      const mobileToken = readMobileBearer(request)
      const mobileSession = mobileToken ? mobileAuth.authenticate(mobileToken) : undefined
      if (mobileToken && !mobileSession) { rejectUpgrade(socket, 401, 'Unauthorized'); return }
      assertApiIdentity(
        request,
        host,
        gatewayToken,
        identity.enabled ? { user: auth.session(request)?.user.id } : undefined,
        mobileSession ? { user: mobileSession.userId, localDefault: mobileSession.localDefault } : undefined,
      )
      if (Date.now() - refreshedAt > 2000) await refresh()
      const selected = match[1] ? byId.get(decode(match[1])) : spaces[0]
      if (!selected) { rejectUpgrade(socket, 404, 'Space Not Found'); return }
      const fresh = await openProject(selected.projectDir)
      authorize(request, fresh, 'member', '连接节点交互终端')
      const targetRunId = decode(match[2]!)
      const targetNodeId = relativePath(decode(match[3]!))
      const paneId = url.searchParams.get('paneId') || undefined
      const ws = acceptWebSocket(request, socket, head)
      await attachNodeTerminalWs(fresh, targetRunId, targetNodeId, paneId, ws, actor(request, fresh), connections)
    })().catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500
      rejectUpgrade(socket, status, status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : 'Upgrade Error')
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port ?? 4870, options.host ?? '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
  } catch (error) { await steward.close(); throw error }
  const maintenance = startMaintenance(() => spaces, (stores, item) => options.onSpaceAnswer ? options.onSpaceAnswer(stores.projectDir, item) : options.onAnswer?.(item))
  const address = server.address() as AddressInfo
  sshDevices.setHubPort(address.port)
  localDevices.setHubPort(address.port)
  void accountDevices.startManaged()
  if (options.autoLocalDevice && !identity.enabled && !gatewayToken) {
    const defaults = localDefaults()
    if (defaults) {
      const ownerId = stewardUserId(spaces[0]?.config.members?.find(member => member.role === 'owner' && member.id !== 'web')?.id ?? 'web')
      void accountDevices.ensureAutoLocal(ownerId, defaults)
    }
  }
  const bindUrl = `http://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}`
  await loginSetup.notice(bindUrl)
  if (identity.bootstrapPath) {
    const base = publicUrl ?? bindUrl
    process.stderr.write(`已启用登录，还没有任何账号：用下面的一次性链接登录，认领第一个管理员账号（也可以改用 MESHONAL_AUTH_ADMINS 指定管理员）\n  ${base}${identity.bootstrapPath}\n`)
  }
  stewardMcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/steward/mcp`
  automationUrl = `http://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}`
  const syncAutomations = async () => {
    const dirs = new Set(spaces.map(s => s.projectDir))
    for (const [dir, pending] of automations) if (!dirs.has(dir)) { await (await pending).close(); automations.delete(dir); await options.onSpaceUnload?.(dir) }
    for (const space of spaces) {
      await automationRuntime(space)
      void sshDevices.startSpace(spaceId(space))
    }
    gitForges.sync()
  }
  try { await syncAutomations() } catch (error) {
    gitForges.close()
    await sshDevices.close(); await localDevices.close(); await loginSetup.close(); await maintenance.close(); await steward.close(); await preview.close()
    for (const pending of automations.values()) await (await pending).close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw error
  }
  let automationRefresh: Promise<void> | undefined
  const automationScanner = setInterval(() => {
    if (closing || automationRefresh) return
    automationRefresh = refresh().then(syncAutomations).catch(() => { process.stderr.write('自动化空间刷新失败，请检查空间配置后重试\n') }).finally(() => { automationRefresh = undefined })
  }, 5000)
  automationScanner.unref()
  let feishuScan: Promise<void> | undefined
  const scanFeishu = () => {
    if (closing || feishuScan) return
    feishuScan = feishu.scan().catch(() => { process.stderr.write('飞书同步延迟，请检查空间配置、队列和磁盘权限\n') })
      .finally(() => { feishuScan = undefined })
  }
  const feishuScanner = feishu.configured ? setInterval(scanFeishu, 2000) : undefined
  feishuScanner?.unref()
  if (feishu.configured) {
    feishu.start()
    scanFeishu()
  }
  github.start()
  let closePromise: Promise<void> | undefined
  return {
    url: `http://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}`,
    async requestStewardReview(dir, input) {
      const stores = spaces.find(space => space.projectDir === dir)
      if (!stores || closing) throw new HttpError(404, '总管所在的空间已卸载')
      await steward.requestReview(stores, input)
    },
    close() {
      if (closePromise) return closePromise
      closing = true
      stopping.abort()
      clearInterval(automationScanner)
      clearInterval(feishuScanner)
      gitForges.close()
      closeAllNodeTerminals()
      closePromise = Promise.all([automationRefresh, refreshing, feishuScan]).then(() => Promise.all([sshDevices.close(), localDevices.close(), loginSetup.close(), feishu.close(), github.close()])).then(async () => { for (const pending of automations.values()) await (await pending).close() }).then(() => maintenance.close()).then(() => steward.close()).then(() => new Promise<void>((resolve, reject) => {
        for (const close of connections) close()
        server.close((error) => { if (error) reject(error); else resolve() })
        server.closeAllConnections()
      }))
      closePromise = closePromise.finally(() => options.bridge ? undefined : bridge.close())
      return closePromise
    },
  }
}

export { discoverSpaces, spaceSummary, spaceId, spaceDetail, workflowStore, repoManager, auditSpace, changeConfig, members, repoBinding, spaceFile, atomicWrite } from './space.js'
export type { LeadMention } from './space-routes.js'

export { projectCommands, attachCrudServices, patchConfig } from './space.js'
export { attachLessons, answerAttention, routingWorkflows } from './commands.js'
export type { M3Callbacks } from './m3-routes.js'

export * from './space-admin.js'
export { deleteRequirement } from './crud-routes.js'
export { convertWorkflow } from './workflow-routes.js'

export { attachKnowledge, configuredChat, stewardModel } from './knowledge-runtime.js'
export { registerStewardRoutes, createStewardDeps } from './steward-routes.js'
export { registerKnowledgeRoutes } from './knowledge-routes.js'

export { StewardMcp } from './steward-mcp.js'
export { stewardRuntime } from './steward-runtime.js'

export { sendToChannel } from './channel-delivery.js'
export { AutomationRuntime } from './automation-runtime.js'

export { listenWeChat } from './wechat-channel.js'
export {
  buildMobilePairUri,
  MOBILE_TOKEN_PREFIX,
  MobileAuthService,
  normalizeMobileHubUrl,
  readMobileBearer,
  type MobilePairExchangeInput,
  type MobilePairStartResult,
  type MobilePlatform,
  type MobilePushProvider,
  type PublicMobileSession,
} from './mobile-auth.js'
export { createMobilePushDispatcher, type MobilePushNotification } from './mobile-push.js'
export { encodeQrMatrix, qrToSvg, qrToTerminal } from './qr.js'
