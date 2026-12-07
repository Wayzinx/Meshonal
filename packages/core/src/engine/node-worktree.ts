import { execFile } from 'node:child_process'
import { readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { RepoManager } from '../interfaces.js'
import type { NodeState } from '../types.js'
import { assertNodeId, assertRunId } from '../store/paths.js'
import { assertNoSymlinks, fileExists } from '../store/fs-utils.js'
import { sha256 } from '../util/hash.js'

export const safeNodeName = (id: string): string => /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)
  ? id : `${id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}-${sha256(id).slice(0, 16)}`
export const nodeWorktreePath = (meshonalDir: string, run: string, node: string): string =>
  resolve(meshonalDir, 'worktrees', assertRunId(run), safeNodeName(assertNodeId(node)))

const exec = promisify(execFile)
async function git(dir: string, ...args: string[]): Promise<string> {
  return (await exec('git', ['--no-optional-locks', '-C', dir, ...args])).stdout.trimEnd()
}

/** 只从当前绑定仓库和运行/节点身份恢复；历史绝对路径只作诊断，不能拿来作为 cwd。 */
export async function locateNodeWorktree(options: { projectDir: string; meshonalDir: string }, repos: RepoManager, run: string, node: string, previous: NonNullable<NodeState['worktree']>) {
  const path = nodeWorktreePath(options.meshonalDir, run, node)
  const branch = `meshonal/${run}/${node}`
  if (![branch, `takt/${run}/${node}`].includes(previous.branch) || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(previous.base)) throw new Error('历史分支或基准提交与节点身份不符')
  const binding = repos.list().find(repo => repo.id === previous.repo)
  if (!binding) throw new Error(`当前空间未绑定仓库 ${previous.repo}`)
  const source = binding.url ? join(options.meshonalDir, 'repos', binding.id) : resolve(options.projectDir, binding.path)
  await assertNoSymlinks(options.meshonalDir, path)
  if (await fileExists(path)) {
    const [actual, common, identity] = await Promise.all([
      realpath(path), binding.url ? realpath(source) : git(source, 'rev-parse', '--path-format=absolute', '--git-common-dir').then(dir => realpath(dir)),
      git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir', '--show-toplevel', `${previous.base}^{commit}`, '--symbolic-full-name', 'HEAD'),
    ])
    const [repoDir, admin, top, base, ref] = identity.split('\n')
    // 搬家后 .git 文件也可能仍指向旧镜像或另一个工作树的登记项。
    if (base !== previous.base || !ref || ![`refs/heads/${previous.branch}`, `refs/heads/${branch}`].includes(ref)
      || await realpath(top!) !== actual || await realpath(repoDir!) !== common
      || await realpath((await readFile(join(admin!, 'gitdir'), 'utf8')).trimEnd()) !== join(actual, '.git')) throw new Error('目标目录已有其他仓库、分支或工作树登记；不会覆盖')
    if (ref !== `refs/heads/${previous.branch}`) await git(path, 'merge-base', '--is-ancestor', `refs/heads/${previous.branch}`, 'HEAD')
    return { tree: { ...previous, path, branch: ref.slice('refs/heads/'.length) } }
  }
  const ref = `refs/heads/${previous.branch}`
  // 不回退到默认分支或初始 base：两者都会丢失前几轮已经提交的工作。
  try { await git(source, 'merge-base', '--is-ancestor', previous.base, ref) }
  catch { throw new Error(`请先在当前绑定仓库恢复节点分支 ${ref} 及其基准 ${previous.base}`) }
  return { ref }
}
