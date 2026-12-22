import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ProjectStores } from '../interfaces.js'
import type { NodeContext, RepoBinding, TestedCode } from '../types.js'
import { SNAPSHOT_PATH, TEST_PATH } from '../engine/gate-edit.js'
import { openProject } from '../store/project.js'
import { isEnoent, writeFileAtomic } from '../store/fs-utils.js'

export const SUMMARY_PATH = 'evidence/summary.json'
type Space = Pick<ProjectStores, 'projectDir' | 'meshonalDir' | 'config'>

const exec = promisify(execFile)
const git = async (dir: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> =>
  (await exec('git', ['-C', dir, ...args], { maxBuffer: 64 * 1024 * 1024, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } })).stdout

/**
 * 工作区现在的内容（含未提交、未跟踪的文件）写成一个 git tree。
 * 用临时 index，不动这个工作树自己的 HEAD 和 index；平台同步进来的技能不算改动。
 * dir 可以是子目录，记的仍是整个工作树：外面没提交的改动一样参与了测试。
 */
export async function workingTree(dir: string): Promise<{ head: string; tree: string }> {
  const scratch = await mkdtemp(join(tmpdir(), 'meshonal-tree-'))
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') }
  try {
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim()
    await git(dir, ['read-tree', head], env)
    await git(dir, ['add', '-A', '--', ':/', ':(top,exclude).agents/skills', ':(top,exclude).claude/skills'], env)
    return { head, tree: (await git(dir, ['write-tree'], env)).trim() }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

/** 产品代码：改了测试、快照、文档，不影响「测的是不是这份代码」。源码里也常有 docs 目录（文档页面），只认仓库根下的。 */
export const isProductPath = (path: string): boolean =>
  !TEST_PATH.test(path) && !SNAPSHOT_PATH.test(path) && !/\.(?:mdx?|txt)$|^docs?\//i.test(path) && !/^\.(?:agents|claude)\/skills\//.test(path)

/** 把统一 diff 按文件拆开，只留产品代码；不是 diff 的内容得到空表。 */
export function productChunks(patch: string): Map<string, string> {
  const chunks = new Map<string, string>()
  for (const chunk of patch.split(/(?=^diff --git )/m)) {
    const path = /^diff --git "?a\/.+?"? "?b\/(.+?)"?$/m.exec(chunk)?.[1]
    if (path && isProductPath(path)) chunks.set(path, chunk)
  }
  return chunks
}

const commonDir = async (dir: string): Promise<string> => realpath((await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())

/** 绑定仓库在本机的位置：远端仓库是空间里的镜像。 */
export const sourceDir = (space: Pick<Space, 'projectDir' | 'meshonalDir'>, repo: RepoBinding): string => repo.url ? join(space.meshonalDir, 'repos', repo.id) : resolve(space.projectDir, repo.path)

/** 一个提交的完整提交号和内容；这个目录里没有这个提交时返回 undefined。 */
export async function commitTree(dir: string, ref: string): Promise<{ commit: string; tree: string } | undefined> {
  const out = await git(dir, ['log', '-1', '--format=%H %T', ref, '--']).catch(() => '')
  const [commit, tree] = out.trim().split(' ')
  return commit && tree ? { commit, tree } : undefined
}

async function bindingOf(space: Space, dir: string): Promise<RepoBinding | undefined> {
  const common = await commonDir(dir)
  for (const repo of space.config.repos ?? []) {
    if (await commonDir(sourceDir(space, repo)).catch(() => undefined) === common) return repo
  }
  return undefined
}

/** 产品代码相对默认分支的改动指纹：提交号变了（变基、只补测试）但改动没变时仍然相同；没有产品改动时没有指纹。 */
export async function productPatchId(dir: string, defaultBranch: string, tree: string): Promise<string | undefined> {
  const base = await git(dir, ['merge-base', 'HEAD', defaultBranch]).catch(() => git(dir, ['merge-base', 'HEAD', `origin/${defaultBranch}`]))
  const patch = [...productChunks(await git(dir, ['diff', base.trim(), tree, '--'])).values()].join('')
  if (!patch) return undefined
  const running = exec('git', ['patch-id', '--stable'])
  running.child.stdin!.end(patch)
  return (await running).stdout.split(' ')[0] || undefined
}

/** 现在这个工作树里是哪份代码；不是 git 工作树时抛错。 */
export async function captureCode(space: Space, dir: string): Promise<TestedCode> {
  const state = await workingTree(dir)
  const repo = await bindingOf(space, dir)
  const patchId = repo && await productPatchId(dir, repo.defaultBranch, state.tree).catch(() => undefined)
  const inside = relative(space.projectDir, dir)
  return { ...(repo ? { repo: repo.id } : {}), dir: inside.startsWith('..') || isAbsolute(inside) ? dir : inside || '.', ...state,
    ...(patchId ? { patchId } : {}), at: new Date().toISOString() }
}

/**
 * 在工作树里执行用例，并把被测代码记进 evidence/summary.json。
 * 执行前先删掉旧汇总：命令没产出新的，就不会把上一次（或别人写的）结果盖上这次的章。
 * 记不下被测代码（例如目录不是 git 仓库）不影响执行用例，只写一条日志。
 */
export async function withTestedCode<T>(ctx: NodeContext, dir: string, run: () => Promise<T>): Promise<T> {
  const file = join(ctx.workspaceDir, SUMMARY_PATH)
  await rm(file, { force: true })
  const tested = await openProject(ctx.projectDir).then((space) => captureCode(space, dir)).catch((error: Error) => {
    ctx.log(`没有记下被测提交：${error.message.trim().split('\n').at(-1)}`)
    return undefined
  })
  const result = await run()
  if (!tested) return result
  let summary: unknown
  try { summary = JSON.parse(await readFile(file, 'utf8')) }
  catch (error) { if (isEnoent(error) || error instanceof SyntaxError) return result; throw error }
  if (typeof summary !== 'object' || summary === null || Array.isArray(summary)) return result
  const { tree } = await workingTree(dir)
  await writeFileAtomic(file, `${JSON.stringify({ ...summary, tested: { ...tested, ...(tree === tested.tree ? {} : { treeAfter: tree }) } }, null, 2)}\n`)
  return result
}

export const listPaths = (paths: string[]): string => `${paths.slice(0, 3).join('、')}${paths.length > 3 ? ` 等 ${paths.length} 个文件` : ''}`

/** 执行之后，同一个工作树里的产品代码又变了：返回说明。没变，或工作树已经回收、比不了，返回 undefined。 */
export async function treeDrift(space: Space, tested: TestedCode): Promise<string | undefined> {
  const dir = resolve(space.projectDir, tested.dir)
  const now = await workingTree(dir).catch(() => undefined)
  const since = tested.treeAfter ?? tested.tree
  if (!now || now.tree === since) return undefined
  const at = `用例测的是 ${tested.head.slice(0, 7)}`
  try {
    const changed = (await git(dir, ['diff', '--name-only', '-z', since, now.tree])).split('\0').filter((path) => path && isProductPath(path))
    return changed.length ? `${at}，之后又改了 ${listPaths(changed)}` : undefined
  } catch {
    // 游离的 tree 过两周会被 git gc 清掉，列不出文件时退回比改动指纹；指纹也对不上就按变了算
    const repo = await bindingOf(space, dir).catch(() => undefined)
    const patchId = repo && await productPatchId(dir, repo.defaultBranch, now.tree).catch(() => undefined)
    return patchId && patchId === tested.patchId ? undefined : `${at}，之后代码有变化`
  }
}
