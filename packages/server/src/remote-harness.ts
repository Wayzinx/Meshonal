import { collectRemoteInputs } from './remote-inputs.js'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { AGENT_EXITED, DEVICE_UNAVAILABLE, assertArtifactPath, assertNoSymlinks, harnessEnvFailure, matchGlob, parseRetryAt, recordHarnessFailure, recordHarnessSuccess, sha256, withFileLock, writeFileAtomic, type HarnessAdapter, type HarnessEvent, type HarnessRequest, type HarnessResult, type HarnessSelector, type ProjectStores } from '@meshonal/core'
import { prepareRemotePatch, remoteBase } from './remote-worktree.js'
import {
  cancelTeamJob,
  deviceAgentTarget,
  deviceDropped,
  enqueueTeamJob,
  matchTeamNodes,
  noDeviceMessage,
  subscribeTeamJobEvents,
  subscribeTeamJobSettled,
  teamJobs,
  type NodeMatchCriteria,
  type TeamJobFile,
  type TeamJobView,
  type TeamNodeMatch,
  type TeamNodeView,
} from './team-hub.js'

const DEFAULT_TIMEOUT_MS = 15 * 60_000
const POLL_FALLBACK_MS = 400

function insideDir(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function safeRelativePath(raw: string): string | undefined {
  const normalized = normalize(raw.replaceAll('\\', '/'))
  if (!normalized || isAbsolute(normalized) || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('\0')) {
    return undefined
  }
  return normalized
}

function parseExpectedOutputs(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    const paths = parsed.filter((item): item is string => typeof item === 'string' && safeRelativePath(item) !== undefined)
    return paths.length ? paths : undefined
  } catch { return undefined }
}

async function prepareArtifacts(projectDir: string, workspaceDir: string | undefined, expected: string[] | undefined, writeScope: string[], artifacts: TeamJobFile[]) {
  if (!artifacts.length) return async () => {}
  if (!workspaceDir || !expected?.length) throw new Error('远端返回了未声明的产物')
  const [root, project] = await Promise.all([realpath(workspaceDir), realpath(projectDir)])
  const seen = new Set<string>()
  const writes: Array<{ target: string; content: string; previous?: Buffer }> = []
  for (const artifact of artifacts) {
    const rel = assertArtifactPath(artifact.path)
    if (seen.has(rel) || !expected.some(pattern => matchGlob(pattern, rel))) throw new Error(`远端产物不在作业输出清单中或重复：${rel}`)
    seen.add(rel)
    const target = resolve(root, rel)
    const projectPath = relative(project, target).split(sep).join('/')
    if (!insideDir(project, target) || !writeScope.some(pattern => matchGlob(pattern, projectPath))) throw new Error(`远端产物不在节点写权限内：${rel}`)
    await assertNoSymlinks(root, target)
    const info = await lstat(target).catch((error: unknown) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined })
    if (info && !info.isFile()) throw new Error(`远端产物目标不是普通文件：${rel}`)
    writes.push({ target, content: artifact.content, previous: info ? await readFile(target) : undefined })
  }
  return async () => {
    const applied: typeof writes = []
    try {
      for (const change of writes) {
        await assertNoSymlinks(root, change.target)
        await writeFileAtomic(change.target, change.content)
        applied.push(change)
      }
    } catch (error) {
      const failures: unknown[] = [error]
      for (const { target, previous } of applied.reverse()) {
        try { if (previous === undefined) await rm(target); else await writeFileAtomic(target, previous) }
        catch (failure) { failures.push(failure) }
      }
      throw failures.length === 1 ? error : new AggregateError(failures, '远端产物写入失败，且未能完整回滚')
    }
  }
}

async function waitForSettled(
  stores: ProjectStores,
  jobId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ job?: TeamJobView; cancelled?: boolean; timedOut?: boolean }> {
  let resolveDone!: (value: { job?: TeamJobView; cancelled?: boolean; timedOut?: boolean }) => void
  const done = new Promise<{ job?: TeamJobView; cancelled?: boolean; timedOut?: boolean }>((resolve) => { resolveDone = resolve })
  let finished = false
  const finish = (value: { job?: TeamJobView; cancelled?: boolean; timedOut?: boolean }) => {
    if (finished) return
    finished = true
    resolveDone(value)
  }
  const offSettled = subscribeTeamJobSettled(stores, jobId, (job) => {
    if (job.status === 'succeeded' || job.status === 'failed') finish({ job })
  })
  const onAbort = () => finish({ cancelled: true })
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs)
  const poller = (async () => {
    while (!finished) {
      const current = (await teamJobs(stores).catch(() => [])).find((item) => item.id === jobId)
      if (current && (current.status === 'succeeded' || current.status === 'failed')) {
        finish({ job: current })
        return
      }
      await sleep(POLL_FALLBACK_MS).catch(() => {})
    }
  })()
  try {
    return await done
  } finally {
    finished = true
    clearTimeout(timer)
    offSettled()
    signal?.removeEventListener('abort', onAbort)
    await poller.catch(() => {})
  }
}

/** 换一台设备可能就好的失败：登录、额度、起不来、中途退出、掉线。超时重跑代价高，交给上层按重试规则处理。 */
const SWITCH_DEVICE = new Set(['登录或认证失败', '额度用完或被限流', '进程启动失败', AGENT_EXITED, DEVICE_UNAVAILABLE])
const MAX_DEVICES = 3
const calls = (node: Pick<TeamNodeView, 'id' | 'displayName'>) => `远端设备「${node.displayName ?? node.id}」`

/**
 * 将项目空间的远端设备池包装为标准 HarnessAdapter 解析器（docs/design/35 §5、43 第二阶段）。
 * 引擎在 HarnessSelector.target 指向远端时通过它自动选机、传输入、流式接收事件并写回产物；
 * 没指定设备时，一台因为环境原因没做成就换下一台。
 */
export function createRemoteHarnessResolver(stores: ProjectStores): (selector: HarnessSelector) => HarnessAdapter | undefined {
  return (selector: HarnessSelector): HarnessAdapter => {
    const { harness, target } = selector
    const label = [
      harness,
      target?.nodeId ? `@${target.nodeId}` : undefined,
      target?.platform,
      target?.tags?.length ? `[${target.tags.join(',')}]` : undefined,
    ].filter(Boolean).join(' ')
    const criteria = (workspace = target?.workspace, pinned?: string): NodeMatchCriteria => ({
      harness, nodeId: pinned ?? target?.nodeId, platform: target?.platform, tags: target?.tags, workspace, pipeline: true,
    })

    const runOn = async (node: TeamNodeMatch, why: string, req: HarnessRequest, repo: boolean, workspace: 'shared' | 'worktree' | undefined, onEvent: (e: HarnessEvent) => void): Promise<HarnessResult & { notStarted?: boolean }> => {
      const jobId = `dag-${randomUUID().slice(0, 12)}`
      const sessionKey = workspace === 'worktree' && req.env?.MESHONAL_RUN_ID && req.env?.MESHONAL_NODE_ID
        ? `dag-${sha256(`${req.env.MESHONAL_RUN_ID}\0${req.env.MESHONAL_NODE_ID}`).slice(0, 24)}`
        : undefined
      const expectedOutputs = parseExpectedOutputs(req.env?.MESHONAL_EXPECTED_OUTPUTS)
      const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const actorId = req.env?.MESHONAL_ROLE ? `workflow:${req.env.MESHONAL_ROLE}` : 'workflow:remote'
      const offEvents = subscribeTeamJobEvents(stores, jobId, (event) => {
        onEvent(event.type === 'started' ? { ...event, deviceId: node.id } : event)
      })
      try {
        req.signal?.throwIfAborted()
        const inputs = await collectRemoteInputs(stores, req.env)
        const baseCommit = repo ? await remoteBase(req.cwd, req.signal) : undefined
        await enqueueTeamJob(stores, {
          id: jobId,
          nodeId: node.id,
          harness,
          prompt: req.prompt,
          actorId,
          pipeline: true,
          ...(req.model ? { model: req.model } : {}),
          ...(req.effort ? { effort: req.effort } : {}),
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          ...(sessionKey ? { sessionKey } : {}),
          ...(req.systemAppend ? { systemAppend: req.systemAppend } : {}),
          ...(req.readOnly ? { readOnly: true } : {}),
          ...(workspace ? { workspace } : {}),
          ...(baseCommit ? { baseCommit } : {}),
          ...(inputs ? { inputs } : {}),
          ...(expectedOutputs ? { expectedOutputs } : {}),
          timeoutMs,
        })
        onEvent({ type: 'message', role: 'system', text: `已派发至${calls(node)}（${harness}，jobId=${jobId}）。${why}` })
        const outcome = await waitForSettled(stores, jobId, timeoutMs, req.signal)
        if (outcome.cancelled) {
          await cancelTeamJob(stores, jobId, '运行已取消').catch(() => {})
          return { ok: false, finalText: '', error: '远端作业已取消' }
        }
        if (outcome.timedOut) {
          await cancelTeamJob(stores, jobId, '等待远端设备结果超时').catch(() => {})
          return { ok: false, finalText: '', error: `等待${calls(node)}结果超时` }
        }
        const job = outcome.job!
        const finalText = job.finalText ?? job.result ?? ''
        if (job.status !== 'succeeded') {
          const result = { ok: false, finalText, sessionId: job.sessionId, usage: job.usage }
          if (job.notStarted) return { ...result, notStarted: true, error: `${calls(node)}没法做：${finalText}` }
          if (deviceDropped(job.result)) return { ...result, error: `${calls(node)}不可用：${job.result}` }
          return { ...result, error: `${calls(node)}执行失败${finalText ? `\n${finalText}` : ''}` }
        }
        if (req.readOnly && (job.artifacts?.length || job.gitDiff)) throw new Error('只读远端作业返回了改动')
        if (baseCommit && job.gitDiff === undefined) throw new Error('远端作业没有交回完整代码补丁')
        if (baseCommit || job.artifacts?.length) await withFileLock(join(stores.meshonalDir, 'remote-results', req.env?.MESHONAL_REQ ?? 'default'), async () => {
          req.signal?.throwIfAborted()
          const writeArtifacts = await prepareArtifacts(stores.projectDir, req.env?.MESHONAL_WORKSPACE, expectedOutputs, req.tools?.writeScope ?? [], job.artifacts ?? [])
          const patch = baseCommit ? await prepareRemotePatch(req.cwd, baseCommit, job.gitDiff!, req.tools?.writeScope ?? [], req.signal) : undefined
          await patch?.apply()
          try { await writeArtifacts() } catch (error) {
            try { await patch?.undo() } catch (rollback) { throw new AggregateError([error, rollback], '远端结果写入失败，且未能回滚代码补丁') }
            throw error
          }
        })
        if (job.changedFiles?.length) {
          onEvent({ type: 'message', role: 'system', text: `远端改动文件（${job.changedFiles.length}）：${job.changedFiles.slice(0, 20).join(', ')}` })
        }
        return {
          ok: true,
          finalText,
          ...(job.structured !== undefined ? { structured: job.structured } : {}),
          ...(job.sessionId ? { sessionId: job.sessionId } : {}),
          ...(job.usage ? { usage: job.usage } : {}),
        }
      } catch (error) {
        return { ok: false, finalText: '', error: error instanceof Error ? error.message : String(error) }
      } finally {
        offEvents()
      }
    }

    return {
      id: `remote:${harness}`,
      displayName: `远端 ${label}`,
      capabilities: {
        resume: true,
        structuredOutput: false,
        toolEvents: true,
        toolPhases: true,
        usage: true,
        cost: true,
        modelOverride: true,
        effortOverride: true,
      },
      async available() {
        const { matches: [node], rejected } = await matchTeamNodes(stores, criteria())
        return node ? { ok: true, detail: `node=${node.id}${node.platform ? ` (${node.platform})` : ''}` } : { ok: false, reason: noDeviceMessage(criteria(), rejected) }
      },
      async run(req: HarnessRequest, onEvent: (e: HarnessEvent) => void): Promise<HarnessResult> {
        const repo = req.env?.MESHONAL_REMOTE_REPO === '1' && !req.readOnly
        const workspace = repo ? 'worktree' : target?.workspace
        const pinned = req.env?.MESHONAL_SESSION_DEVICE?.trim() || undefined
        const wanted = criteria(workspace, pinned)
        const tried: Array<{ id: string; name: string; reason: string }> = []
        for (;;) {
          const { matches, rejected } = await matchTeamNodes(stores, wanted)
          const passed = [...tried, ...rejected.filter(item => !tried.some(({ id }) => id === item.id))]
          const node = matches.find(item => !tried.some(({ id }) => id === item.id))
          if (!node) return { ok: false, finalText: '', error: `${pinned ? '原会话在这台设备上，无法继续。' : ''}${noDeviceMessage(wanted, passed)}` }
          const why = [
            pinned ? '接着原会话，仍在这台' : matches.length > 1 ? `${matches.length} 台能接，选它：${node.why}` : `只有它能接：${node.why}`,
            ...(pinned || target?.nodeId ? [] : passed.slice(0, 3).map(({ name, reason }) => `${name} ${reason}`)),
          ].join('；')
          const startedAt = Date.now()
          const { notStarted, ...result } = await runOn(node, why, req, repo, workspace, onEvent)
          const health = deviceAgentTarget(node.id, harness)
          if (result.ok) {
            await recordHarnessSuccess(node.healthDir, health, Date.now() - startedAt)
            return result
          }
          if (req.signal?.aborted) return result
          const error = result.error ?? ''
          const kind = harnessEnvFailure(error)
          // 目录、提交这类缺的是这件事要的条件，不说明 Agent 有问题，不记冷却
          if (kind && !notStarted) await recordHarnessFailure(node.healthDir, health, kind, error, undefined, parseRetryAt(error))
          const another = notStarted || (kind !== undefined && SWITCH_DEVICE.has(kind))
          if (!another || pinned || target?.nodeId || tried.length + 1 >= MAX_DEVICES) return result
          tried.push({ id: node.id, name: node.displayName ?? node.id, reason: notStarted ? result.finalText : kind! })
          onEvent({ type: 'message', role: 'system', text: `${calls(node)}没做成（${notStarted ? result.finalText : kind}），换一台再试` })
        }
      },
    }
  }
}
