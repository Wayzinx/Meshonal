import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { parsePositiveInt, UsageError, type ParsedCli } from './args.js'
import { inside, localCodex, workerDirectories, type WorkerOutcome } from './worker-harness.js'
import { detectLocalAgents, locateAgentBinary, parseCustomAgents, type AgentRunOutcome, type CustomAgentSpec } from './worker-agents.js'
import type { WorkerHarnessEvent } from './worker-acp.js'
import { workerEventBatches } from './worker-events.js'
import { executeDeviceSetupDirective, parseSetupDirective, resolveTrustedPathDirs } from './worker-setup.js'
import { discoverWorkspaceDirs, pickRepoDir, resolveWorkerDir, workerDirs, workspaceRoots, type WorkerDir } from './worker-directories.js'
import { WorkerModelCache } from './worker-model-cache.js'
import { prepareJobWorkspace, type JobFile } from './worker-workspace.js'
import { postTeamBytes, postTeamJson, record, RemoteError, REQUEST_MS, teamEndpoint, teamId, validToken, type TeamDestination } from './team-transport.js'
import { applyLinkSelfUpdate, canSelfUpdateScript, currentLinkBuildId, isManagedLinkService, parseLinkUpdateDirective, restartLinkProcess, type LinkUpdateDirective } from './link-update.js'

export interface WorkerOptions extends TeamDestination {
  harness: string
  project: string
  token: string
  tags?: string[]
  agents?: string[]
  /** 除 project 外，机主允许 Agent 工作的目录（docs/design/46 §6）。Hub 只拿到 id 和显示名，作业里只认 id。 */
  dirs?: string[]
  /** 仅本机托管进程提供，返回 dirs 之外新授权的目录真实绝对路径，重启时也按原路径核对。 */
  getLocalDirs?: () => readonly string[]
  workspaceRoots?: string[]
  concurrency?: number
  worktree?: boolean
  /** 测试或自定义脚本路径覆盖；默认取打包后的 LINK_BUILD_ID 与 process.argv[1]。 */
  linkVersion?: string
  scriptPath?: string
  onSelfUpdated?: (buildId: string) => void
}

interface Job {
  id: string
  claimId: string
  prompt: string
  harness?: string
  model?: string
  effort?: string
  sessionId?: string
  systemAppend?: string
  readOnly?: boolean
  workspace?: 'shared' | 'worktree'
  inputs?: JobFile[]
  expectedOutputs?: string[]
  baseCommit?: string
  timeoutMs?: number
  dir?: string
  sessionKey?: string
}

export { workerDirs, type WorkerDir } from './worker-directories.js'

type Call = (action: 'poll' | 'heartbeat' | 'events' | 'finish' | 'update-ack' | 'setup-report', payload: object, signal?: AbortSignal, timeout?: number) => Promise<unknown>
type Report = (message: string) => void
const POLL_MS = 2000
const POLL_MAX_BACKOFF_MS = 10_000
const FINISH_DEADLINE_MS = 30_000
const HEARTBEAT_MS = 5000
const UPDATE_BACKOFF_MS = 10 * 60 * 1000
const EVENT_FLUSH_MS = 250
const EVENT_BATCH_SIZE = 10
const REFRESH_AGENTS_MS = 60_000
const REFRESH_DIRS_MS = 15_000
const retryable = (error: unknown) => error instanceof RemoteError && error.retryable
const authError = (error: unknown) => error instanceof RemoteError && (error.status === 401 || error.status === 403)

function createConnection(url: URL, { token, harness }: WorkerOptions) {
  let session = randomUUID()
  const call: Call = (action, payload, signal, timeout) => postTeamJson(url, action, { ...payload, session, harness }, { token, signal, timeout })
  const resetSession = () => { session = randomUUID() }
  return { call, resetSession }
}

function assignment(value: unknown): Job | null {
  const job = record(value) && value.job
  if (job === null) return null
  if (!record(job) || typeof job.id !== 'string' || !teamId(job.id) || typeof job.claimId !== 'string' || !teamId(job.claimId)
    || typeof job.prompt !== 'string' || Buffer.byteLength(job.prompt) > 64 * 1024) throw new Error('Team Worker 任务响应不合法')
  return {
    id: job.id,
    claimId: job.claimId,
    prompt: job.prompt,
    ...(typeof job.harness === 'string' && teamId(job.harness) ? { harness: job.harness } : {}),
    ...(typeof job.model === 'string' ? { model: job.model } : {}),
    ...(typeof job.effort === 'string' ? { effort: job.effort } : {}),
    ...(typeof job.sessionId === 'string' ? { sessionId: job.sessionId } : {}),
    ...(typeof job.systemAppend === 'string' ? { systemAppend: job.systemAppend } : {}),
    ...(typeof job.readOnly === 'boolean' ? { readOnly: job.readOnly } : {}),
    ...(job.workspace === 'shared' || job.workspace === 'worktree' ? { workspace: job.workspace } : {}),
    ...(Array.isArray(job.inputs) ? { inputs: job.inputs as JobFile[] } : {}),
    ...(Array.isArray(job.expectedOutputs) ? { expectedOutputs: job.expectedOutputs as string[] } : {}),
    ...(typeof job.baseCommit === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(job.baseCommit) ? { baseCommit: job.baseCommit } : {}),
    ...(typeof job.timeoutMs === 'number' && job.timeoutMs > 0 ? { timeoutMs: job.timeoutMs } : {}),
    // 显式指定的无效目录也要交给 resolveWorkerDir 拒绝，不能当作未指定。
    ...(job.dir !== undefined ? { dir: typeof job.dir === 'string' && teamId(job.dir) ? job.dir : '' } : {}),
    ...(typeof job.sessionKey === 'string' && teamId(job.sessionKey) ? { sessionKey: job.sessionKey } : {}),
  }
}

async function renew(call: Call, job: object, signal: AbortSignal, deadline: number): Promise<number> {
  for (;;) {
    const sent = performance.now()
    const left = Math.floor(deadline - sent)
    if (left <= 0 || signal.aborted) throw new Error('无法确认任务租约')
    try {
      const ack = await call('heartbeat', job, signal, Math.min(left, REQUEST_MS))
      if (!record(ack) || typeof ack.leaseMs !== 'number' || !Number.isSafeInteger(ack.leaseMs) || ack.leaseMs < 10_000 || ack.leaseMs > 60_000) {
        throw new Error('Team Worker 租约响应不合法')
      }
      const expires = sent + ack.leaseMs - 1000
      if (expires <= performance.now()) throw new Error('租约响应到达时已过期')
      return expires
    } catch (error) {
      if (!retryable(error) || signal.aborted) throw error
      await delay(Math.min(1000, Math.max(0, deadline - performance.now())), undefined, { signal })
    }
  }
}

async function finish(call: Call, payload: object, stop: AbortSignal, report: Report): Promise<void> {
  const deadline = performance.now() + FINISH_DEADLINE_MS
  for (;;) {
    try {
      const ack = await call('finish', payload)
      if (!record(ack) || ack.ok !== true) throw new Error('Team Worker 完成响应不合法')
      return
    } catch (error) {
      if (stop.aborted) return
      if (error instanceof RemoteError && error.status === 409) {
        report('任务认领已失效；请检查工作目录，Worker 不会重跑。')
        return
      }
      if (authError(error)) throw error
      if (!retryable(error) || performance.now() >= deadline) {
        // 断网超时不应杀掉整个常驻 Link：放弃这一单回执，让主循环继续重连保活。
        report('无法确认任务结果是否送达（连接中断），该作业不会重跑；Link 将继续保持在线并等待重连。')
        return
      }
      await delay(1000, undefined, { signal: stop }).catch(() => {})
    }
  }
}

async function runLegacyCodexJob(call: Call, job: Job, run: Awaited<ReturnType<typeof localCodex>>, stop: AbortSignal, report: Report): Promise<void> {
  const claim = { id: job.id, claimId: job.claimId }
  let expires: number
  try { expires = await renew(call, claim, stop, performance.now() + 15_000) } catch (error) {
    await finish(call, { ...claim, status: 'failed', result: '无法确认任务租约，未启动 Codex。' }, stop, report)
    if (!stop.aborted) report(error instanceof Error ? error.message : '无法确认任务租约')
    return
  }
  const watch = new AbortController()
  const signal = AbortSignal.any([watch.signal, stop])
  const leaseLost = new AbortController()
  const keepalive = (async () => {
    try {
      for (;;) {
        await delay(Math.min(HEARTBEAT_MS, Math.max(0, expires - performance.now())), undefined, { signal })
        expires = await renew(call, claim, signal, expires)
      }
    } catch { if (!signal.aborted) leaseLost.abort() }
  })()
  let outcome: WorkerOutcome
  try { outcome = await run(job.prompt, AbortSignal.any([signal, leaseLost.signal])) }
  finally { watch.abort(); await keepalive }
  await finish(call, { ...claim, ...outcome }, stop, report)
}

async function runMultiAgentJob(options: {
  call: Call
  job: Job
  nodeId: string
  projectDir: string
  home: string
  defaultHarness: string
  defaultWorktree?: boolean
  customSpecs: CustomAgentSpec[]
  inventory?: Awaited<ReturnType<typeof detectLocalAgents>>
  dirs?: WorkerDir[]
  stop: AbortSignal
  report: Report
}): Promise<void> {
  const { call, job, nodeId, home, defaultHarness, defaultWorktree, customSpecs, stop, report } = options
  const claim = { id: job.id, claimId: job.claimId }
  const targetHarness = job.harness ?? defaultHarness
  let expires: number
  try { expires = await renew(call, claim, stop, performance.now() + 15_000) } catch (error) {
    await finish(call, { ...claim, status: 'failed', result: `无法确认任务租约，未启动 ${targetHarness}。` }, stop, report)
    if (!stop.aborted) report(error instanceof Error ? error.message : '无法确认任务租约')
    return
  }

  const watch = new AbortController()
  const signal = AbortSignal.any([watch.signal, stop])
  const leaseLost = new AbortController()
  const runSignal = AbortSignal.any([signal, leaseLost.signal])
  const eventQueue: WorkerHarnessEvent[] = []
  let flushing: Promise<void> = Promise.resolve()

  const flushEvents = () => {
    if (!eventQueue.length || leaseLost.signal.aborted) return
    const pending = eventQueue.splice(0)
    flushing = flushing.then(async () => {
      for (const events of workerEventBatches(pending)) {
        if (stop.aborted || leaseLost.signal.aborted) break
        try {
          const reply = await call('events', { ...claim, events }, stop, REQUEST_MS)
          if (record(reply) && reply.cancelled === true) leaseLost.abort()
        } catch (error) {
          if (error instanceof RemoteError && error.status === 409) leaseLost.abort()
          else if (!stop.aborted) report('部分设备事件未能送达，工具记录可能不完整。')
        }
      }
    })
  }
  const eventTimer = setInterval(flushEvents, EVENT_FLUSH_MS)

  const keepalive = (async () => {
    try {
      for (;;) {
        await delay(Math.min(HEARTBEAT_MS, Math.max(0, expires - performance.now())), undefined, { signal })
        expires = await renew(call, claim, signal, expires)
      }
    } catch { if (!signal.aborted) leaseLost.abort() }
  })()

  let outcome: AgentRunOutcome = { status: 'failed', result: '任务未执行。' }
  // Agent 还没启动就停下的，Hub 可以放心换一台设备
  let notStarted = true
  let collected: { artifacts?: JobFile[]; gitDiff?: string; changedFiles?: string[] } = {}
  // 领取后再解目录 id，目录被移除或换成链接时不能退回主目录继续跑。
  const needsWorktree = job.baseCommit !== undefined || job.workspace === 'worktree' || (job.workspace === undefined && defaultWorktree === true)
  const prepare = async () => {
    const byRepo = options.dirs?.length && (job.baseCommit !== undefined || (job.workspace === 'worktree' && job.dir === undefined))
    const dir = byRepo ? await pickRepoDir(options.projectDir, options.dirs, job.dir, job.baseCommit) ?? job.dir : job.dir
    const projectDir = await resolveWorkerDir(options.projectDir, options.dirs, dir, needsWorktree)
    if (projectDir === undefined) throw new Error('设备上的工作目录已失效，或不支持所选工作方式；请重新选择目录')
    return prepareJobWorkspace({
      projectDir, home, nodeId, jobId: job.id,
      requestedMode: job.workspace, defaultWorktree,
      inputs: job.inputs, expectedOutputs: job.expectedOutputs, baseCommit: job.baseCommit, sessionKey: job.sessionKey,
    })
  }
  const workspace = await prepare().catch((error: unknown) => {
    outcome = { status: 'failed', result: `准备工作区失败：${error instanceof Error ? error.message : String(error)}` }
    return undefined
  })

  try {
    if (workspace) {
      const detected = options.inventory ?? await detectLocalAgents(options.projectDir, customSpecs, targetHarness, { signal: stop })
      const runner = detected.runners.get(targetHarness)
      if (!runner) {
        outcome = { status: 'failed', result: detected.capabilities.find(a => a.harness === targetHarness)?.reason ?? `本机未找到可用的 ${targetHarness} Agent。` }
      } else if (job.readOnly && (!/^(?:codex|claude-code(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,31})?)$/.test(targetHarness) || customSpecs.some(spec => spec.id === targetHarness))) {
        outcome = { status: 'failed', result: `远端 ${targetHarness} 不支持强制只读，作业未执行。` }
      } else {
        notStarted = false
        outcome = await runner({
          prompt: `${job.prompt}${workspace.promptSuffix}`,
          cwd: workspace.cwd,
          inputDir: workspace.inputDir,
          model: job.model,
          effort: job.effort,
          sessionId: job.sessionId,
          systemAppend: job.systemAppend,
          readOnly: job.readOnly,
          timeoutMs: job.timeoutMs,
          signal: runSignal,
          onEvent: (event) => {
            eventQueue.push(event)
            if (eventQueue.length >= EVENT_BATCH_SIZE) flushEvents()
          },
        })
        if (outcome.status === 'succeeded') {
          try { collected = await workspace.collect(job.expectedOutputs) }
          catch { outcome = { status: 'failed', result: '无法完整采集远端改动，未发布结果。' } }
        }
      }
    }
  } finally {
    clearInterval(eventTimer)
    flushEvents()
    await flushing.catch(() => {})
    watch.abort()
    await keepalive
    await workspace?.cleanup().catch(() => {})
  }

  const payload = {
    ...claim,
    status: outcome.status,
    result: outcome.result,
    ...(notStarted ? { notStarted } : {}),
    ...(outcome.finalText !== undefined ? { finalText: outcome.finalText } : {}),
    ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
    ...(collected.artifacts?.length ? { artifacts: collected.artifacts } : {}),
    ...(collected.gitDiff !== undefined ? { gitDiff: collected.gitDiff } : {}),
    ...(collected.changedFiles?.length ? { changedFiles: collected.changedFiles } : {}),
  }
  await finish(call, payload, stop, report)
}

export async function runTeamWorker(options: WorkerOptions, stop: AbortSignal, report: Report = () => {}): Promise<void> {
  const endpoint = teamEndpoint(options)
  if (!validToken(options.token)) throw new UsageError('Worker token 不合法')
  if (!teamId(options.harness)) throw new UsageError('Worker --harness 不合法')
  const customSpecs = parseCustomAgents(options.agents)
  const { cwd, home } = await workerDirectories(options.project)
  const isLegacyCodex = options.harness === 'codex'
    && !options.tags?.length
    && !options.dirs?.length
    && !options.getLocalDirs
    && !options.workspaceRoots?.length
    && !customSpecs.length
    && !options.worktree
    && (options.concurrency === undefined || options.concurrency === 1)

  const { call, resetSession } = createConnection(endpoint, options)

  const linkVersion = options.linkVersion ?? currentLinkBuildId()
  const scriptPath = options.scriptPath ?? process.argv[1]
  const canSelfUpdate = linkVersion !== undefined ? await canSelfUpdateScript(scriptPath, options.linkVersion !== undefined) : false
  const managedService = isManagedLinkService()
  const failedUpdates = new Map<string, number>()

  const handleUpdateDirective = async (directive: LinkUpdateDirective, waitActive: () => Promise<void>): Promise<boolean> => {
    const failedAt = failedUpdates.get(directive.buildId)
    if (failedAt !== undefined && Date.now() - failedAt < UPDATE_BACKOFF_MS) return false
    report(`收到 Hub 升级指令（${directive.buildId}），等待当前作业排空后升级…`)
    await waitActive()
    if (stop.aborted) return false
    if (linkVersion && directive.buildId === linkVersion) {
      await call('update-ack', { buildId: directive.buildId, ok: true }, stop).catch(() => {})
      return false
    }
    if (!canSelfUpdate || !scriptPath) {
      const reason = '当前运行方式不支持原地自升级（需通过单文件 meshonal-link.mjs 运行）'
      failedUpdates.set(directive.buildId, Date.now())
      await call('update-ack', { buildId: directive.buildId, ok: false, error: reason }, stop).catch(() => {})
      report(reason)
      return false
    }
    try {
      const { data } = await postTeamBytes(endpoint, 'link-bundle', {
        harness: options.harness,
        session: options.node,
        buildId: directive.buildId,
      }, { token: options.token, signal: stop, timeout: 30_000 })
      await applyLinkSelfUpdate({ scriptPath, data, expectedSha256: directive.sha256, verifyHelp: options.linkVersion === undefined })
      await call('update-ack', { buildId: directive.buildId, ok: true }, stop).catch(() => {})
      report(`Link 已升级至 ${directive.buildId}，正在重启…`)
      if (options.onSelfUpdated) options.onSelfUpdated(directive.buildId)
      else restartLinkProcess(scriptPath, process.argv.slice(2))
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failedUpdates.set(directive.buildId, Date.now())
      await call('update-ack', { buildId: directive.buildId, ok: false, error: message.slice(0, 400) }, stop).catch(() => {})
      report(`Link 自升级失败，恢复正常接活：${message}`)
      return false
    }
  }

  const modelCache = new WorkerModelCache()
  const cachedModels = modelCache.models
  // 与 Hub accountScope 对齐，普通空间的 auto Worker 不发布机主私人账号。
  const personal = /^u\.[a-f0-9]{32}$/.test(options.space)
  let excludedDirs: string[] = []
  const activeSetups = new Set<string>()
  const setupPromises = new Set<Promise<void>>()

  const dispatchSetup = (rawSetup: unknown, onAgentsUpdated?: (next: Awaited<ReturnType<typeof detectLocalAgents>>) => void) => {
    const directive = parseSetupDirective(rawSetup)
    if (!directive || activeSetups.has(directive.id)) return
    activeSetups.add(directive.id)
    if (['set-key', 'delete-key', 'install', 'login'].includes(directive.kind)) modelCache.set(directive.agent)
    const run = (async () => {
      const trustedDirs = await resolveTrustedPathDirs(cwd, inside, excludedDirs)
      await executeDeviceSetupDirective({
        directive,
        cwd,
        home,
        trustedDirs,
        locateAgentBin: async (harness) => {
          const located = await locateAgentBinary(cwd, harness, customSpecs, excludedDirs, personal)
          return { bin: located.bin, acpCommand: located.acpCommand, claudePrefix: located.claudePrefix, customTransport: customSpecs.find(s => s.id === harness)?.transport }
        },
        onModelsDiscovered: (harness, models) => {
          modelCache.set(harness, models)
        },
        onRefreshAgents: async () => {
          const excluded = excludedDirs
          const next = await detectLocalAgents(cwd, customSpecs, options.harness, { cachedModels, personal, excludedDirs: excluded, fresh: true, signal: stop })
          if (excluded === excludedDirs) onAgentsUpdated?.(next)
          return next.capabilities
        },
        onReport: async (progress, agents) => {
          await call('setup-report', { ...progress, ...(agents ? { agents } : {}) }, stop, REQUEST_MS)
        },
        signal: stop,
      })
    })().catch((error: unknown) => {
      report(`设备配置指令执行异常：${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => {
      activeSetups.delete(directive.id)
      setupPromises.delete(run)
    })
    setupPromises.add(run)
  }

  // 单槽位 Codex 保留经典任务格式；带约束的作业走支持完整请求的执行器。
  if (isLegacyCodex) {
    const run = await localCodex(cwd)
    let poll = 1
    let disconnected = false
    let conflictReported = false
    let retryDelayMs = POLL_MS
    while (!stop.aborted) {
      let reply: unknown
      let job: Job | null
      try {
        const meta = linkVersion ? { poll, linkVersion, canSelfUpdate, managedService } : { poll }
        reply = await call('poll', meta, stop)
        job = assignment(reply)
      } catch (error) {
        if (stop.aborted) return
        if (error instanceof RemoteError && error.status === 409) {
          if (!conflictReported) report('等待旧 Link 会话租约释放或状态同步，稍后自动恢复连接…')
          conflictReported = true
          // 旧进程刚退出或轮询序号失步：换新 session 从 poll=1 退避重试，避免 30 秒租约窗口直接把新进程撞死。
          resetSession()
          poll = 1
          await delay(POLL_MS, undefined, { signal: stop }).catch(() => {})
          continue
        }
        if (!retryable(error)) throw error
        if (!disconnected) report('暂时无法连到 Team Hub；将自动重试并恢复连接。')
        disconnected = true
        await delay(retryDelayMs, undefined, { signal: stop }).catch(() => {})
        retryDelayMs = Math.min(POLL_MAX_BACKOFF_MS, retryDelayMs * 2)
        continue
      }
      if (disconnected || conflictReported) report('已恢复与 Team Hub 的连接。')
      disconnected = false
      conflictReported = false
      retryDelayMs = POLL_MS
      poll++
      if (record(reply) && reply.setup) dispatchSetup(reply.setup)
      const update = record(reply) ? parseLinkUpdateDirective(reply.update) : undefined
      if (update && await handleUpdateDirective(update, async () => { await Promise.allSettled([...setupPromises]) })) return
      if (job) {
        if (job.readOnly || job.workspace || job.inputs?.length || job.expectedOutputs?.length || job.model || job.effort || job.sessionId || job.systemAppend || job.timeoutMs || job.baseCommit) {
          await runMultiAgentJob({ call, job, nodeId: options.node, projectDir: cwd, home, defaultHarness: 'codex', customSpecs, stop, report })
        } else await runLegacyCodexJob(call, job, run, stop, report)
      } else await delay(POLL_MS, undefined, { signal: stop }).catch(() => {})
    }
    await Promise.allSettled([...setupPromises])
    return
  }

  // 多 Agent / 多槽位 / 扩展模式
  const platform: 'mac' | 'linux' = process.platform === 'darwin' ? 'mac' : 'linux'
  const maxConcurrency = Math.max(1, Math.min(16, options.concurrency ?? (options.harness === 'auto' ? 2 : 1)))
  const fixedDirs = await workerDirs(cwd, options.dirs)
  const roots = await workspaceRoots(options.workspaceRoots)
  let localPaths = options.getLocalDirs?.().slice() ?? []
  let dirs = await discoverWorkspaceDirs(roots, fixedDirs, [], localPaths)
  let dirsRefreshedAt = Date.now()
  const fixedExclusions = [...fixedDirs.map(dir => dir.path), ...roots]
  excludedDirs = [...fixedExclusions, ...localPaths]
  const detect = () => detectLocalAgents(cwd, customSpecs, options.harness, { cachedModels, personal, excludedDirs, signal: stop })
  let detected = await detect()
  if (stop.aborted) return
  if (options.harness !== 'auto' && !detected.runners.has(options.harness)) {
    const reason = detected.capabilities.find(c => c.harness === options.harness)?.reason
    throw new UsageError(reason ?? `找不到可执行的 ${options.harness}；请先安装并加入安全 PATH`)
  }
  let refreshedAt = Date.now()
  let discovering = modelCache.refresh(detected.catalogs, stop)
  let refreshing: Promise<void> | undefined
  const adopt = (next: typeof detected) => {
    detected = next
    discovering = modelCache.refresh(next.catalogs, stop)
    refreshedAt = Date.now()
  }
  const active = new Set<Promise<void>>()
  let poll = 1
  let disconnected = false
  let conflictReported = false
  let retryDelayMs = POLL_MS
  let fatalError: unknown

  try {
    while (!stop.aborted && !fatalError) {
      const nextPaths = options.getLocalDirs?.() ?? localPaths
      const changed = nextPaths.length !== localPaths.length || nextPaths.some((path, i) => path !== localPaths[i])
      if (changed) {
        localPaths = nextPaths.slice()
        excludedDirs = [...fixedExclusions, ...localPaths]
      }
      if (changed || ((roots.length || localPaths.length) && Date.now() - dirsRefreshedAt >= REFRESH_DIRS_MS)) {
        dirs = await discoverWorkspaceDirs(roots, fixedDirs, dirs, localPaths)
        dirsRefreshedAt = Date.now()
      }
      if (changed) {
        // 授权的目录变了，旧清单里可能有现在不该信的程序：重新探测完再接活
        adopt(await detect())
        if (stop.aborted) break
      } else if (!refreshing && Date.now() - refreshedAt >= REFRESH_AGENTS_MS) {
        // 定期复查放在后台：一遍要好几秒，不能让派来的活等着，也不能误了心跳
        const before = detected
        refreshing = detect().then(next => { if (before === detected && !stop.aborted) adopt(next) })
          .catch((error: unknown) => { fatalError ??= error }).finally(() => { refreshing = undefined })
      }
      const pollPayload = {
        poll,
        platform,
        maxConcurrency,
        // 新 Hub 按 dirs 里的 git 判断；旧 Hub 只认这一项
        workspaceModes: dirs.some(dir => dir.git) ? ['shared', 'worktree'] : ['shared'],
        agents: detected.capabilities.map(agent => ({ ...agent, models: agent.available ? cachedModels.get(agent.harness) : undefined })),
        dirs: dirs.map(({ id, label, git }) => ({ id, label, ...(git ? { git } : {}) })),
        ...(options.tags?.length ? { tags: options.tags } : {}),
        ...(linkVersion ? { linkVersion, canSelfUpdate, managedService } : {}),
      }
      let reply: unknown
      let job: Job | null
      try {
        reply = await call('poll', pollPayload, stop)
        job = assignment(reply)
      } catch (error) {
        if (stop.aborted) break
        if (error instanceof RemoteError && error.status === 409) {
          if (!conflictReported) report('等待旧 Link 会话租约释放或状态同步，稍后自动恢复连接…')
          conflictReported = true
          if (active.size === 0) {
            resetSession()
            poll = 1
          }
          await delay(POLL_MS, undefined, { signal: stop }).catch(() => {})
          continue
        }
        if (!retryable(error)) throw error
        if (!disconnected) report('暂时无法连到 Team Hub；将自动重试并恢复连接。')
        disconnected = true
        await delay(retryDelayMs, undefined, { signal: stop }).catch(() => {})
        retryDelayMs = Math.min(POLL_MAX_BACKOFF_MS, retryDelayMs * 2)
        continue
      }
      if (disconnected || conflictReported) report('已恢复与 Team Hub 的连接。')
      disconnected = false
      conflictReported = false
      retryDelayMs = POLL_MS
      poll++
      if (record(reply) && reply.setup) {
        dispatchSetup(reply.setup, adopt)
      }
      const update = record(reply) ? parseLinkUpdateDirective(reply.update) : undefined
      if (update && await handleUpdateDirective(update, async () => { await Promise.allSettled([...active, ...setupPromises]) })) {
        return
      }
      if (job) {
        const running = runMultiAgentJob({
          call,
          job,
          nodeId: options.node,
          projectDir: cwd,
          home,
          defaultHarness: options.harness,
          defaultWorktree: options.worktree || maxConcurrency > 1,
          customSpecs,
          inventory: detected,
          dirs,
          stop,
          report,
        }).catch((error: unknown) => {
          if (authError(error)) fatalError ??= error
          else if (!stop.aborted) report(`作业执行异常：${error instanceof Error ? error.message : String(error)}`)
        }).finally(() => {
          active.delete(running)
        })
        active.add(running)
        // 作业各自续租。满槽后必须等 finish 回执释放槽位，单槽位提前 poll 会被 Hub 拒绝。
        if (active.size < maxConcurrency) await delay(50, undefined, { signal: stop }).catch(() => {})
        else await Promise.race(active)
      } else {
        await delay(POLL_MS, undefined, { signal: stop }).catch(() => {})
      }
    }
  } finally {
    await Promise.allSettled([...active, ...setupPromises, discovering, refreshing])
  }
  if (fatalError && !stop.aborted) throw fatalError
}

async function readToken(): Promise<string> {
  if (process.stdin.isTTY) throw new UsageError('从标准输入传入单个 Worker token（不要放在命令行或环境变量中）')
  let token = ''
  for await (const chunk of process.stdin) {
    token += String(chunk)
    if (token.length > 258) throw new UsageError('Worker token 不合法')
  }
  return token.replace(/\r?\n$/, '')
}

export async function runWorkerCommand({ options, positionals }: ParsedCli): Promise<number> {
  const { hub, space, node, harness, project, tag, agent, dir, workspaceRoots, concurrency, worktree } = options
  if (positionals.length || !hub || !space || node?.length !== 1 || !harness || !project) {
    throw new UsageError('用法：meshonal worker --hub URL --space ID --node ID --harness auto|AgentID --project DIR [--tag T] [--agent id=cmd] [--dir 目录] [--workspace-root 目录] [--concurrency N] [--worktree]（token 从 stdin 读入）')
  }
  const parsedConcurrency = concurrency !== undefined ? parsePositiveInt(concurrency, '--concurrency') : undefined
  const token = await readToken()
  return withWorkerSignals(async ({ signal }) => {
    await runTeamWorker({
      hub, space, node: node[0]!, harness, project, token,
      tags: tag, agents: agent, dirs: dir, workspaceRoots, concurrency: parsedConcurrency, worktree,
    }, signal, reportWorker)
  })
}

export const reportWorker: Report = (message) => { process.stderr.write(`${message}\n`) }

export async function withWorkerSignals(run: (stop: AbortController) => Promise<void>): Promise<number> {
  const stop = new AbortController()
  const abort = () => stop.abort()
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  try {
    await run(stop)
    return 0
  } catch (error) {
    if (stop.signal.aborted) return 0
    throw error
  } finally {
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}
