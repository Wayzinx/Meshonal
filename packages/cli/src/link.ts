import { deviceLinkHarnesses } from '@meshonal/harness'
import { parsePositiveInt, UsageError, type ParsedCli } from './args.js'
import { readLinkCode } from './link-code.js'
import { linkStore } from './link-store.js'
import { postTeamJson, record, RemoteError, teamEndpoint, validToken } from './team-transport.js'
import { workerDirectories } from './worker-harness.js'
import { reportWorker, runTeamWorker, withWorkerSignals } from './worker.js'

const SUPPORTED_LINK_HARNESSES = new Set(deviceLinkHarnesses)

export function runLinkCommand({ options, positionals }: ParsedCli): Promise<number> {
  const { hub, space, node, project, relink, harness: rawHarness, tag, agent, dir, workspaceRoots, concurrency, worktree } = options
  if (positionals.length || !hub || !space || node?.length !== 1 || !node[0] || !project) {
    throw new UsageError('用法：meshonal link --hub URL --space ID --node ID --project DIR [--harness auto|内置AgentID] [--tag T] [--agent id=cmd] [--dir 目录] [--workspace-root 目录] [--concurrency N] [--worktree] [--relink]（配对码从 stdin 读入）')
  }
  const harness = rawHarness ?? 'codex'
  if (!SUPPORTED_LINK_HARNESSES.has(harness)) {
    throw new UsageError(`--harness 不受支持：${harness}（支持：${[...SUPPORTED_LINK_HARNESSES].join(' / ')}）`)
  }
  const parsedConcurrency = concurrency !== undefined ? parsePositiveInt(concurrency, '--concurrency') : undefined
  const destination = { hub, space, node: node[0] }
  const endpoint = teamEndpoint(destination)
  return withWorkerSignals(async (stop) => {
    const { signal } = stop
    const { cwd, home } = await workerDirectories(project).catch((error: NodeJS.ErrnoException) => {
      if (error.code) throw new UsageError('无法访问 --project 或 Worker 配置目录')
      throw error
    })
    const store = await linkStore(home, cwd, endpoint)
    const exchangeAndSave = async () => {
      const code = await readLinkCode(stop)
      const reply = await postTeamJson(endpoint, 'link', { code, harness }, { signal })
      if (!record(reply) || typeof reply.token !== 'string' || !validToken(reply.token)) throw new Error('Team Hub 返回的链接凭据无效')
      await store.save(reply.token)
      return reply.token
    }
    let token = await store.load()
    if (token === undefined || relink) token = await exchangeAndSave()
    while (!signal.aborted) {
      try {
        await runTeamWorker({
          ...destination,
          harness,
          project: cwd,
          token,
          tags: tag,
          agents: agent,
          dirs: dir,
          workspaceRoots,
          concurrency: parsedConcurrency,
          worktree,
        }, signal, reportWorker)
        return
      } catch (error) {
        // 交互终端遇到 401（例如网页端点击了重新配对）时直接提示贴新码，避免要求用户手工加 --relink 重跑。
        if (error instanceof RemoteError && error.status === 401 && process.stdin.isTTY && !signal.aborted) {
          process.stderr.write('当前保存的链接凭据已失效（可能已重新配对）。直接粘贴新的配对码即可恢复连接（Ctrl+C 退出）：\n')
          token = await exchangeAndSave()
          continue
        }
        if (error instanceof RemoteError && (error.status === 401 || error.status === 403)) {
          throw new Error(`${error.message}；请用新的配对码与 --relink 替换凭据`)
        }
        throw error
      }
    }
  })
}
