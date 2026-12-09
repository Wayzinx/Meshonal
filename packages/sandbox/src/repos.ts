import { access, mkdir, readdir, realpath, lstat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { assertNoSymlinks, assertRunId, nodeWorktreePath, withLock, type RepoBinding, type RepoManager } from '@meshonal/core'
import { collect, launch } from './runtime.js'
import { bootstrapWorktree } from './bootstrap.js'
import { releaseWorktreePorts, runWorktreeTeardown } from './checkpoints.js'

/** git 退出码不符合预期；stderr 单独带着（可能含仓库地址），由调用方脱敏后给人看。 */
export class GitCommandError extends Error {
  constructor(readonly command: string, readonly code: number, readonly stderr: string, cwd: string) {
    super(`git ${command} failed in ${cwd} (exit ${code})`)
  }
}

async function git(cwd: string, args: string[], allowed = [0]): Promise<string> {
  const result = await collect(launch('git', ['-C', cwd, ...args]), undefined, 120_000)
  if (!allowed.includes(result.code)) throw new GitCommandError(args[0]!, result.code, result.stderr, cwd)
  return result.stdout
}

const IDENTITY = ['-c', 'user.name=Meshonal', '-c', 'user.email=meshonal@localhost']

export function createRepoManager(options: { projectDir: string; meshonalDir: string; repos: RepoBinding[] }): RepoManager {
  const repos = structuredClone(options.repos)
  const worktrees = resolve(options.meshonalDir, 'worktrees')
  for (const repo of repos) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(repo.id)) throw new Error(`Invalid repo ID: ${repo.id}`)
  }
  if (new Set(repos.map(repo => repo.id)).size !== repos.length) throw new Error('Duplicate repo IDs')

  function binding(id: string): RepoBinding {
    const repo = repos.find(repo => repo.id === id)
    if (!repo) throw new Error(`Unknown repository: ${id}`)
    return repo
  }
  function source(repo: RepoBinding): string {
    return repo.url ? resolve(options.meshonalDir, 'repos', repo.id) : resolve(options.projectDir, repo.path)
  }
  async function key(repo: RepoBinding): Promise<string> {
    if (repo.url) return source(repo)
    return realpath((await git(source(repo), ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())
  }
  async function sync(repo: RepoBinding): Promise<string> {
    const dir = source(repo)
    if (repo.url) {
      try { await access(dir) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        await mkdir(dirname(dir), { recursive: true })
        await git(options.projectDir, ['clone', '--mirror', '--', repo.url, dir])
      }
      // 绑定的地址改过（PATCH、解绑后重新绑定同名仓库）时，已有镜像要跟着换远程，不能继续拉旧地址
      await git(dir, ['remote', 'set-url', '--', 'origin', repo.url])
      // 只更新远程 heads；不能用 mirror refspec 删除正在使用的 meshonal 分支。
      await git(dir, ['fetch', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*'])
    }
    return (await git(dir, ['rev-parse', '--verify', '--end-of-options', `${repo.url ? 'refs/remotes/origin/' : 'refs/heads/'}${repo.defaultBranch}^{commit}`])).trim()
  }
  async function owner(path: string): Promise<{ path: string; source: string; key: string; repo: RepoBinding }> {
    const target = resolve(path)
    const rel = relative(worktrees, target)
    if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel) || rel.split(sep).length !== 2) throw new Error('Worktree path is outside managed run/node directories')
    if ((await lstat(target)).isSymbolicLink()) throw new Error('Worktree path must not be a symlink')
    const actual = await realpath(target)
    if (actual !== join(await realpath(worktrees), rel)) throw new Error('Worktree path traverses a symlink')
    const common = await realpath((await git(target, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())
    for (const repo of repos) {
      const dir = source(repo)
      const repoCommon = repo.url ? await realpath(dir) : await key(repo)
      if (repoCommon === common) return { path: target, source: dir, key: await key(repo), repo }
    }
    throw new Error('Worktree does not belong to a configured repository')
  }
  return {
    list: () => structuredClone(repos),
    async sync(repoId) {
      const repo = binding(repoId)
      return withLock(await key(repo), async () => ({ head: await sync(repo) }))
    },
    async createWorktree(input) {
      const repo = binding(input.repoId)
      const path = nodeWorktreePath(options.meshonalDir, input.runId, input.nodeId)
      const branch = `meshonal/${input.runId}/${input.nodeId}`
      return withLock(await key(repo), async () => {
        await assertNoSymlinks(options.meshonalDir, path)
        const existingBranch = !input.merge?.length && input.base === `refs/heads/${branch}`
        const historical = existingBranch || input.base === `refs/heads/takt/${input.runId}/${input.nodeId}`
        // 节点历史分支或本运行已有的本地提交就在绑定仓库中；离线恢复或叠加上游时不依赖远端可用。
        const localBase = typeof input.base === 'string' && (
          /^(?:refs\/heads\/)?(?:meshonal|takt)\//.test(input.base)
          || /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(input.base)
        ) ? await git(source(repo), ['rev-parse', '--verify', '--end-of-options', `${input.base}^{commit}`]).then(out => out.trim(), () => undefined) : undefined
        const latest = historical || localBase ? undefined : await sync(repo)
        await git(source(repo), ['check-ref-format', '--branch', branch])
        const base = input.base === undefined ? latest! : localBase ?? (await git(source(repo), ['rev-parse', '--verify', '--end-of-options', `${input.base}^{commit}`])).trim()
        await mkdir(dirname(path), { recursive: true })
        // 从本节点原分支恢复时不覆盖或强占其它检出；Git 会拒绝仍在使用的分支。
        await git(source(repo), existingBranch ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, base])
        try {
          // 依赖多个上游任务时，从第一个上游开出后依次合并其余上游
          for (const commit of input.merge ?? []) {
            const resolved = (await git(source(repo), ['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`])).trim()
            const merged = await collect(launch('git', ['-C', path, ...IDENTITY, 'merge', '--no-edit', '--no-ff', resolved]), undefined, 120_000)
            if (merged.code !== 0) {
              const conflicts = (await git(path, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean)
              throw new Error(`叠加上游任务的改动冲突：${conflicts.join(', ') || `合并 ${resolved.slice(0, 12)} 失败`}；请调整任务依赖或手工合并后重试`)
            }
          }
          let sharedSource = source(repo)
          if (repo.url && repo.share?.length) {
            sharedSource = resolve(options.meshonalDir, 'repos', `${repo.id}-checkout`)
            try { await access(sharedSource) } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
              await git(source(repo), ['worktree', 'add', '--detach', sharedSource, base])
            }
          }
          const bootstrap = await bootstrapWorktree(repo, sharedSource, path)
          return { path, branch, base, ...(bootstrap ? { bootstrap } : {}) }
        } catch (cause) {
          // 失败的引导不能留下占用同名分支的半成品，保证再次尝试可以重新创建。
          await git(source(repo), ['worktree', 'remove', '--force', path])
          if (!existingBranch) await git(source(repo), ['branch', '-D', branch])
          throw cause
        }
      })
    },
    async diff(worktreePath, base) {
      const repo = await owner(worktreePath)
      return withLock(repo.key, async () => {
        const commit = (await git(repo.path, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`])).trim()
        let patch = await git(repo.path, ['diff', '--binary', '--no-ext-diff', '--no-textconv', commit, '--'])
        const changed = await git(repo.path, ['diff', '--name-only', '-z', commit, '--'])
        const untracked = (await git(repo.path, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
        for (const file of untracked) patch += await git(repo.path, ['diff', '--no-index', '--binary', '--no-ext-diff', '--no-textconv', '--', '/dev/null', file], [0, 1])
        return { patch, files: [...new Set([...changed.split('\0').filter(Boolean), ...untracked])].sort() }
      })
    },
    async commit(worktreePath, message) {
      const tree = await owner(worktreePath)
      return withLock(tree.key, async () => {
        // 和集成一致：同步进来的技能、共享目录的软链不算任务改动
        const excluded = ['.agents/skills', '.claude/skills', ...tree.repo.share ?? []].map(path => `:(exclude)${path}`)
        await git(tree.path, ['add', '-A', '--', '.', ...excluded])
        if ((await git(tree.path, ['diff', '--cached', '--name-only'])).trim()) await git(tree.path, [...IDENTITY, 'commit', '--no-verify', '-m', message])
        return (await git(tree.path, ['rev-parse', 'HEAD'])).trim()
      })
    },
    async removeWorktree(worktreePath) {
      const repo = await owner(worktreePath)
      await withLock(repo.key, async () => {
        await runWorktreeTeardown(repo.repo, repo.path).catch(() => {})
        await git(repo.source, ['worktree', 'remove', '--force', repo.path])
        await git(repo.source, ['worktree', 'prune'])
        releaseWorktreePorts(repo.repo.id, repo.path)
      })
    },
  }
}

/**
 * 这个仓库开出、仍在 .meshonal/worktrees/<runId>/ 下的工作区（按 git 公共目录归属，只看给定的运行）。
 * 解绑前用来确认没有进行中的任务还在用它；镜像或本地仓库已经不存在时不可能有工作区。
 */
export async function repoWorktrees(options: { projectDir: string; meshonalDir: string }, repo: RepoBinding, runIds: string[]): Promise<Array<{ runId: string; path: string }>> {
  const dir = repo.url ? resolve(options.meshonalDir, 'repos', repo.id) : resolve(options.projectDir, repo.path)
  let common: string
  try { common = await realpath(repo.url ? dir : (await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()) } catch { return [] }
  const found: Array<{ runId: string; path: string }> = []
  for (const runId of runIds) {
    const runDir = join(resolve(options.meshonalDir, 'worktrees'), assertRunId(runId))
    let nodes: string[]
    try { nodes = await readdir(runDir) } catch { continue }
    for (const node of nodes) {
      const path = join(runDir, node)
      try { if (await realpath((await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()) === common) found.push({ runId, path }) } catch { /* 不是 git 工作区 */ }
    }
  }
  return found
}
