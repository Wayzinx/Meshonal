import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { assertArtifactPath, assertNoSymlinks, matchGlob, withFileLock, writeFileAtomic, type HarnessAdapter, type HarnessEvent, type HarnessRequest, type HarnessResult, type HarnessSelector, type ProjectStores } from '@meshonal/core'
import { prepareRemotePatch, remoteBase } from './remote-worktree.js'
import {
  cancelTeamJob,
  enqueueTeamJob,
  selectBestTeamNode,
  subscribeTeamJobEvents,
  subscribeTeamJobSettled,
  TEAM_INPUTS_BYTES,
  teamJobs,
  type TeamJobFile,
  type TeamJobView,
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

async function collectInputs(workspaceDir: string | undefined, rawInputs: string | undefined): Promise<TeamJobFile[] | undefined> {
  if (!workspaceDir || !rawInputs) return undefined
  let paths: unknown
  try { paths = JSON.parse(rawInputs) } catch { return undefined }
  if (!Array.isArray(paths) || !paths.length) return undefined
  const root = await realpath(workspaceDir).catch(() => undefined)
  if (!root) return undefined
  const files: TeamJobFile[] = []
  let total = 0
  for (const item of paths) {
    if (typeof item !== 'string') continue
    const rel = safeRelativePath(item)
    if (!rel) continue
    const abs = await realpath(join(root, rel)).catch(() => undefined)
    if (!abs || !insideDir(root, abs)) continue
    const bytes = await readFile(abs).catch(() => undefined)
    if (!bytes) continue
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error(`远端输入不支持二进制文件：${rel}`)
    const content = bytes.toString('utf8')
    const size = bytes.length
    if (total + size > TEAM_INPUTS_BYTES) continue
    total += size
    files.push({ path: rel, content })
  }
  return files.length ? files : undefined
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

export interface RemoteHarnessResolverOptions {
  /** 可选：读取空间准入表以补全静态/Link 设备的 platform 与 tags。 */
  extraMeta?: () => Promise<Map<string, { platform?: 'mac' | 'linux'; tags?: string[] }>>
}

/**
 * 将项目空间的远端设备池包装为标准 HarnessAdapter 解析器（docs/design/35 §5）。
 * 引擎在 HarnessSelector.target 指向远端时通过它自动选机、传输入、流式接收事件并写回产物。
 */
export function createRemoteHarnessResolver(
  stores: ProjectStores,
  options: RemoteHarnessResolverOptions = {},
): (selector: HarnessSelector) => HarnessAdapter | undefined {
  return (selector: HarnessSelector): HarnessAdapter => {
    const target = selector.target
    const label = [
      selector.harness,
      target?.nodeId ? `@${target.nodeId}` : undefined,
      target?.platform,
      target?.tags?.length ? `[${target.tags.join(',')}]` : undefined,
    ].filter(Boolean).join(' ')
    const findCandidate = async (workspace = target?.workspace) => selectBestTeamNode(stores, {
      harness: selector.harness,
      nodeId: target?.nodeId,
      platform: target?.platform,
      tags: target?.tags,
      workspace,
    }, await options.extraMeta?.())

    return {
      id: `remote:${selector.harness}`,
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
        const node = await findCandidate()
        if (!node) {
          const hint = target?.nodeId
            ? `远端设备 ${target.nodeId} 离线或未启用 ${selector.harness}`
            : `没有在线且支持 ${label} 的远端设备`
          return { ok: false, reason: hint }
        }
        return { ok: true, detail: `node=${node.id}${node.platform ? ` (${node.platform})` : ''}` }
      },
      async run(req: HarnessRequest, onEvent: (e: HarnessEvent) => void): Promise<HarnessResult> {
        const repo = req.env?.MESHONAL_REMOTE_REPO === '1' && !req.readOnly
        const workspace = repo ? 'worktree' : target?.workspace
        const node = await findCandidate(workspace)
        if (!node) {
          return { ok: false, finalText: '', error: `没有在线且支持 ${label} 的远端设备` }
        }
        const jobId = `dag-${randomUUID().slice(0, 12)}`
        const inputs = await collectInputs(req.env?.MESHONAL_WORKSPACE, req.env?.MESHONAL_INPUTS)
        const expectedOutputs = parseExpectedOutputs(req.env?.MESHONAL_EXPECTED_OUTPUTS)
        const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
        const actorId = req.env?.MESHONAL_ROLE ? `workflow:${req.env.MESHONAL_ROLE}` : 'workflow:remote'
        const offEvents = subscribeTeamJobEvents(stores, jobId, onEvent)
        try {
          req.signal?.throwIfAborted()
          const baseCommit = repo ? await remoteBase(req.cwd, req.signal) : undefined
          await enqueueTeamJob(stores, {
            id: jobId,
            nodeId: node.id,
            harness: selector.harness,
            prompt: req.prompt,
            actorId,
            ...(req.model ? { model: req.model } : {}),
            ...(req.effort ? { effort: req.effort } : {}),
            ...(req.sessionId ? { sessionId: req.sessionId } : {}),
            ...(req.systemAppend ? { systemAppend: req.systemAppend } : {}),
            ...(req.readOnly ? { readOnly: true } : {}),
            ...(workspace ? { workspace } : {}),
            ...(baseCommit ? { baseCommit } : {}),
            ...(inputs ? { inputs } : {}),
            ...(expectedOutputs ? { expectedOutputs } : {}),
            timeoutMs,
          })
          onEvent({ type: 'message', role: 'system', text: `已派发至远端设备 ${node.id}（${selector.harness}，jobId=${jobId}）` })
          const outcome = await waitForSettled(stores, jobId, timeoutMs, req.signal)
          if (outcome.cancelled) {
            await cancelTeamJob(stores, jobId, '运行已取消').catch(() => {})
            return { ok: false, finalText: '', error: '远端作业已取消' }
          }
          if (outcome.timedOut) {
            await cancelTeamJob(stores, jobId, '等待远端设备结果超时').catch(() => {})
            return { ok: false, finalText: '', error: `等待远端设备 ${node.id} 结果超时` }
          }
          const job = outcome.job!
          const finalText = job.finalText ?? job.result ?? ''
          if (job.status !== 'succeeded') {
            return { ok: false, finalText, sessionId: job.sessionId, usage: job.usage, error: finalText || `远端设备 ${node.id} 执行失败` }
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
      },
    }
  }
}
