import { processBridge } from '../bridge.js'
import { loadRuntimeProfiles } from '../runtime-profiles.js'
import { access } from 'node:fs/promises'
import { createRemoteHarnessResolver, discoverSpaces, createServer, spaceId, type LeadMention, type ServerOptions } from '@meshonal/server'
import { createGoalDriver, learnFromRun, resetHarnessCircuit, resumeInBackground, RuntimeConfigError, validateHarnessSelector, type AttentionItem, type ProjectStores, type MeshonalConfig } from '@meshonal/core'
import { createHarnesses } from '@meshonal/harness'
import { createPrinter } from '../output.js'
import { engineDependencies, loadRuntime, webDir, type ProjectContext } from '../project.js'
import { serializeRun } from '../resume-lock.js'
import { resumeOnce } from './run.js'
import { executeCommand } from '../execute-command.js'
import { createRuntimeCatalog } from '../catalog.js'
import { createProjectLead, watchLeadEvents, type ProjectLead } from '../lead.js'
import { validateRuntime } from '../runtime-validation.js'
import { normalizeConfig, runtimeProviders, redactConfigError } from '../runtime-config.js'
import { goalDriveAllowlist } from '../goal-drive-scope.js'
import { reportWorker, runTeamWorker } from '../worker.js'

export interface ServeOptions {
  project?: string
  spaces?: string
  onLeadMention?: LeadMention
  onSpaceLeadMention?: ServerOptions['onSpaceLeadMention']
  port?: number
  host?: string
  json: boolean
}

async function webDirectory(): Promise<string | undefined> {
  try {
    await access(webDir)
    return webDir
  } catch {
    return undefined
  }
}

function liveView<T extends object>(read: () => T): T {
  return new Proxy({} as T, {
    get: (_, key) => Reflect.get(read(), key),
    has: (_, key) => Reflect.has(read(), key),
    ownKeys: () => Reflect.ownKeys(read()),
    getOwnPropertyDescriptor: (_, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(read(), key)
      return descriptor ? { ...descriptor, configurable: true } : undefined
    },
  })
}

/** 注册表在节点取适配器时读最新版本；已取出的适配器、provider 和请求不变。 */
export function liveRuntime(initial: ProjectContext) {
  let current = initial
  const wrap = (read: () => ProjectContext): ProjectContext => ({ ...initial,
    stores: { ...initial.stores, config: liveView(() => read().stores.config) },
    harnesses: liveView(() => read().harnesses), profiles: liveView(() => read().profiles),
    providers: liveView(() => read().providers),
  })
  const context = wrap(() => current)
  function syncNonRuntime(config: MeshonalConfig) {
    const old = current.stores.config
    current = { ...current, stores: { ...current.stores, config: { ...config,
      providers: old.providers, models: old.models, roles: old.roles, harnesses: old.harnesses, harnessOverrides: old.harnessOverrides,
      lead: { ...config.lead, harness: old.lead?.harness }, route: { ...config.route, harness: old.route?.harness },
      steward: { ...config.steward, harness: old.steward?.harness }, lessons: { ...config.lessons, learner: old.lessons?.learner },
      scheduling: { ...config.scheduling, harness: old.scheduling?.harness },
    } } }
  }
  function prepare(config: MeshonalConfig) {
    const normalized = normalizeConfig(config)
    const providers = runtimeProviders(normalized, initial.plugins.providers)
    const harnesses = createHarnesses({ config: normalized, projectDir: initial.stores.projectDir, providers, mockScript: initial.mockScript })
    for (const [id, harness] of Object.entries(initial.plugins.harnesses)) {
      if (Object.hasOwn(harnesses, id)) throw new Error(`harness 名称冲突：${id}`)
      Object.defineProperty(harnesses, id, { value: harness, enumerable: true, configurable: true })
    }
    const next = { ...current, stores: { ...current.stores, config: normalized }, providers, harnesses }
    const resolveRemote = createRemoteHarnessResolver(next.stores)
    for (const selector of [...Object.values(normalized.roles ?? {}), normalized.lead?.harness, normalized.route?.harness, normalized.steward?.harness, normalized.lessons?.learner, normalized.scheduling?.harness]) {
      if (selector) validateHarnessSelector(selector, normalized, harnesses, processBridge, resolveRemote)
    }
    let activated = false
    return { context: wrap(() => activated ? current : next), activate() { current = next; activated = true } }
  }
  async function refreshProfiles() {
    const profiles = await loadRuntimeProfiles(current.stores.paths.agents, current.plugins.roles)
    current = { ...current, profiles }
  }
  return { context, syncNonRuntime, prepare, refreshProfiles }
}

export async function createLiveProject(initial: ProjectContext,
  onPresence: Parameters<typeof createProjectLead>[1], invalidate: (projectDir: string) => void,
  allowlist = goalDriveAllowlist(process.env.MESHONAL_GOAL_DRIVE_ALLOWLIST), requestStewardReview?: import('@meshonal/core').LeadRuntimeOptions['requestStewardReview']) {
  const runtime = liveRuntime(initial)
  const { context } = runtime
  validateRuntime(context, console.warn)
  let lead: ProjectLead
  const driver = createGoalDriver({ stores: context.stores, getLead: () => lead,
    requirementIds: allowlist && (allowlist.get(spaceId(context.stores)) ?? new Set<string>()),
    onError: (id, error) => console.warn(`目标持续推进失败 (${id})：${redactConfigError(context.stores.config, error)}`) })
  const learning = new Set<Promise<unknown>>()
  const onAttentionHandled = (item: AttentionItem) => driver.wake(item.requirementId)
  const onRunSettled = (state: import('@meshonal/core').RunState) => {
    driver.wake(state.requirementId)
    if (state.workflowId !== 'lead' && state.status !== 'running' && state.status !== 'waiting_human') {
      const job = learnFromRun({ stores: context.stores, runId: state.runId }).catch(() => undefined).finally(() => { learning.delete(job) })
      learning.add(job)
    }
  }
  lead = await createProjectLead(context, onPresence, { onAttentionHandled, onRunSettled, requestStewardReview })
  // 只保留一个事件观察者；旧 Lead 的在途工作继续完成，新消息交给更新后的 Lead。
  const stop = await watchLeadEvents(context, { ...lead,
    onRunEvent: (runId, event) => lead.onRunEvent(runId, event),
    drain: () => lead.drain(),
  })
  const retired = new Set<Promise<void>>()
  const retiredLeads = new Set<ProjectLead>()
  const handleRetiredAttention = async (item: AttentionItem): Promise<boolean> => {
    for (const old of retiredLeads) {
      if (old.hasActiveRun(item.runId) && await old.onAttention(item)) return true
    }
    return false
  }
  const wrapLead = (instance: ProjectLead) => ({
    ...instance,
    onMessage: async (...args: Parameters<ProjectLead['onMessage']>) => { await runtime.refreshProfiles(); return instance.onMessage(...args) },
    onAttention: async (item: AttentionItem) => (await handleRetiredAttention(item)) || instance.onAttention(item),
  })
  driver.start()
  return {
    context,
    goalDrive: driver,
    get lead() { return wrapLead(lead) },
    async resolveRuntime(stores: ProjectStores) {
      runtime.syncNonRuntime(stores.config)
      await runtime.refreshProfiles()
      return engineDependencies(context)
    },
    async getCommands(stores: ProjectStores) {
      runtime.syncNonRuntime(stores.config)
      await runtime.refreshProfiles()
      return lead.commands
    },
    async prepareRuntime(config: MeshonalConfig) {
      try {
        const prepared = runtime.prepare(config)
        const nextLead = await createProjectLead(prepared.context, onPresence, { onBeforeAttention: handleRetiredAttention, onAttentionHandled, onRunSettled, requestStewardReview })
        return () => {
          const old = lead
          prepared.activate()
          lead = nextLead
          driver.wake()
          invalidate(context.stores.projectDir)
          void resetHarnessCircuit(context.stores.meshonalDir).catch(() => undefined)
          retiredLeads.add(old)
          const draining = old.drain().catch(error => { console.warn(redactConfigError(config, error)) }).finally(() => { retired.delete(draining); retiredLeads.delete(old) })
          retired.add(draining)
        }
      } catch (error) { throw new RuntimeConfigError(400, `${redactConfigError(config, error)}；请修正运行时配置后重试`) }
    },
    async stop() {
      try { await driver.stop(); await stop() }
      finally { await Promise.all([...retired, ...learning]) }
    },
  }
}

export function liveProjects(initial: ProjectContext[],
  onPresence: (dir: string, id: string, presence: import('@meshonal/core').LeadPresence) => void,
  invalidate: (dir: string) => void, requestStewardReview?: NonNullable<Awaited<ReturnType<typeof createServer>>['requestStewardReview']>) {
  const allowlist = goalDriveAllowlist(process.env.MESHONAL_GOAL_DRIVE_ALLOWLIST)
  const runtimes = new Map<string, Awaited<ReturnType<typeof createLiveProject>>>()
  const loading = new Map<string, Promise<Awaited<ReturnType<typeof createLiveProject>>>>()
  const seeds = new Map(initial.map(context => [context.stores.projectDir, context]))
  const ensure = (dir: string) => {
    const ready = runtimes.get(dir)
    if (ready) return Promise.resolve(ready)
    let pending = loading.get(dir)
    if (!pending) {
      pending = (async () => {
        const context = seeds.get(dir) ?? await loadRuntime(dir, { warn: console.warn })
        const runtime = await createLiveProject(context, (id, presence) => onPresence(dir, id, presence), invalidate, allowlist,
          requestStewardReview && (input => requestStewardReview(dir, input)))
        runtimes.set(dir, runtime)
        seeds.delete(dir)
        return runtime
      })().finally(() => { loading.delete(dir) })
      loading.set(dir, pending)
    }
    return pending
  }
  const remove = async (dir: string) => {
    const runtime = await loading.get(dir) ?? runtimes.get(dir)
    if (runtime) { runtimes.delete(dir); await runtime.stop(); invalidate(dir) }
  }
  return { runtimes, ensure, remove, async close() {
    await Promise.allSettled([...loading.values()])
    try { await Promise.all([...runtimes.keys()].map(remove)) } finally { await processBridge.close() }
  } }
}

export async function runServe(options: ServeOptions): Promise<void> {
  if (options.project && options.spaces) throw new Error('--project 与 --spaces 不能同时指定')
  const loaded = options.spaces
    ? await Promise.all((await discoverSpaces(options.spaces)).map((stores) => loadRuntime(stores.projectDir, { warn: console.warn })))
    : [await loadRuntime(options.project, { warn: console.warn })]
  const listeners = new Map<string, Set<(presence: import('@meshonal/core').LeadPresence) => void>>()
  const catalog = createRuntimeCatalog()
  let activeServer: Awaited<ReturnType<typeof createServer>> | undefined
  const projects = liveProjects(loaded, (dir, id, presence) => {
    for (const send of listeners.get(`${dir}:${id}`) ?? []) send(presence)
  }, catalog.invalidate, async (dir, input) => {
    if (!activeServer?.requestStewardReview) throw new Error('总管复核入口尚未启动')
    await activeServer.requestStewardReview(dir, input)
  })
  const { runtimes } = projects
  try { await Promise.all(loaded.map(context => projects.ensure(context.stores.projectDir))) }
  catch (error) { await projects.close(); throw error }
  const projectDir = loaded[0]?.stores.projectDir ?? options.spaces!
  const printer = createPrinter(options.json)
  const dir = await webDirectory()
  if (dir === undefined) {
    printer.warn(`Web 控制台未构建（${webDir} 不存在），先运行 npm run build -w @meshonal/web；API 仍可用。`)
  }
  const serverOptions: ServerOptions = {
    bridge: processBridge,
    onSpaceLoad: async stores => { await projects.ensure(stores.projectDir) },
    onSpaceUnload: projects.remove,
    onLeadMention: options.onLeadMention,
    onSpaceLeadMention: options.onSpaceLeadMention ?? (options.onLeadMention
      ? (_, id, message) => options.onLeadMention!(id, message)
      : async (dir, id, message) => { await runtimes.get(dir)!.lead.onMessage(id, message) }),
    ...(options.spaces ? { spacesDir: options.spaces } : { projectDir }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(dir === undefined ? {} : { webDir: dir }),
    runLocalWorker: (opts, signal) => runTeamWorker(opts, signal, reportWorker),
    autoLocalDevice: true,
    onSpaceAnswer: async (dir, item) => {
      const runtime = runtimes.get(dir)!
      try { await resumeAfterAnswer(runtime.context, item, runtime.lead) }
      finally { runtime.goalDrive.wake(item.requirementId) }
    },
    onGoalDriveWake: (dir, id) => { runtimes.get(dir)?.goalDrive.wake(id) },
    prepareRuntime: async (stores, config) => {
      const runtime = runtimes.get(stores.projectDir)!
      if (!runtime) throw new RuntimeConfigError(400, '空间运行时未加载；请重新启动 serve 后重试')
      return runtime.prepareRuntime(config)
    },
    resolveRuntime: (stores) => runtimes.get(stores.projectDir)!.resolveRuntime(stores),
    getCommands: (stores) => runtimes.get(stores.projectDir)!.getCommands(stores),
    getLeadPresence: (dir, id) => runtimes.get(dir)!.lead.getPresence(id),
    resendTask: async (dir, id, message, reason) => runtimes.get(dir)?.lead.resendTask(id, message, reason),
    subscribeLead: (dir, id, send) => {
      const key = `${dir}:${id}`
      const bucket = listeners.get(key) ?? new Set()
      bucket.add(send); listeners.set(key, bucket)
      return () => { bucket.delete(send); if (!bucket.size) listeners.delete(key) }
    },
    ...catalog,
  }
  let server: Awaited<ReturnType<typeof createServer>>
  try { server = activeServer = await createServer(serverOptions) }
  catch (error) { await projects.close(); throw error }
  if (options.json) printer.data({ url: server.url, projectDir })
  else printer.text(`${printer.colors.green('✔')} meshonal 已启动：${server.url}  ${printer.colors.dim(projectDir)}`)
  // serve 常驻：等待进程信号，收到后关闭。
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      resolve()
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
  try { await server.close() } finally { await projects.close() }
}

/**
 * 自动交还待办走同一个 Lead 后台续跑入口；无 Lead 的旧调用保留 CLI 保存的运行选项。
 */
const backgroundResumes = new Set<Promise<unknown>>()

/** 等无 Lead 时的后台续跑全部收尾（含质量同步）；测试清理目录前要等，否则还在写的文件会让 rm 报 ENOTEMPTY。 */
export async function settleBackgroundResumes(): Promise<void> {
  while (backgroundResumes.size) await Promise.allSettled([...backgroundResumes])
}

export async function resumeAfterAnswer(context: ProjectContext, item: AttentionItem, lead?: ProjectLead): Promise<void> {
  if (lead) {
    if (!await lead.onAttention(item)) await executeCommand(context.stores, lead.commands, 'run.resume', { runId: item.runId }, '待办回答后继续运行')
    return
  }
  await serializeRun(item.runId, async () => {
    const state = await context.stores.runs.get(item.runId)
    if (!state) return
    // 已终结的运行不需要 resume。
    if (state.status === 'succeeded' || state.status === 'failed' || state.status === 'cancelled') return
    const report = async (error: unknown) => {
      await context.stores.chat.post(item.requirementId, { author: { type: 'system', id: 'engine' }, kind: 'system',
        text: `运行失败：${error instanceof Error ? error.message : String(error)}`, refs: { runId: item.runId } })
    }
    await resumeInBackground(onStarted => resumeOnce(context, item.runId, { autoApprove: false, json: true }, createPrinter(true), onStarted), {
      onError: report,
      onSettled: async result => { if (result?.status === 'failed') await report(Object.values(result.nodes).find(node => node.error)?.error ?? '节点执行失败') },
      jobs: backgroundResumes,
    })
  })
}
