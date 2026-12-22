import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, opendir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { UsageError } from './args.js'
import { workerDirectories } from './worker-harness.js'
import { isGitRepo } from './worker-workspace.js'

const exec = promisify(execFile)
const FETCH_MS = 60_000
const MAX_DIRS = 16 // 旧 Hub 也只接收 16 项
const MAX_ROOTS = 8
const MAX_ROOT_ENTRIES = 512
const unsafeLabel = /[\p{Cc}\u2028\u2029]/u

/** id 由设备上的真实路径算出，刷新目录或重启 Link 后仍能找到原会话。 */
export interface WorkerDir { id: string; label: string; path: string; git: boolean; discovered?: true }

function directoryLabel(home: string, path: string): string {
  const rel = relative(home, path)
  return rel && !rel.startsWith('..') && !rel.startsWith(sep) ? `~/${rel}` : path
}

async function describe(path: string, label: string, git?: boolean): Promise<WorkerDir> {
  return { id: `d${createHash('sha256').update(path).digest('hex').slice(0, 12)}`, path, label, git: git ?? await isGitRepo(path) }
}

export async function workerDirs(project: string, extra: string[] = []): Promise<WorkerDir[]> {
  const dirs: WorkerDir[] = []
  for (const raw of [project, ...extra]) {
    const { cwd, home } = await workerDirectories(raw)
    if (dirs.some(dir => dir.path === cwd)) continue
    if (dirs.length >= MAX_DIRS) throw new UsageError('主目录和 --dir 合计最多 16 个工作目录')
    const label = directoryLabel(home, cwd)
    if (label.length > 200 || unsafeLabel.test(label)) throw new UsageError('工作目录路径过长或含控制字符')
    dirs.push(await describe(cwd, label))
  }
  return dirs
}

export async function workspaceRoots(paths: string[] = []): Promise<string[]> {
  const roots = new Set<string>()
  for (const path of paths) {
    const { cwd } = await workerDirectories(path).catch(error => {
      throw new UsageError(`--workspace-root 必须是可访问的专用目录：${error instanceof Error ? error.message : String(error)}`)
    })
    roots.add(cwd)
    if (roots.size > MAX_ROOTS) throw new UsageError('最多 8 个 --workspace-root 目录')
  }
  return [...roots]
}

async function isSameDirectory(path: string): Promise<boolean> {
  try { return await realpath(path) === path && (await stat(path)).isDirectory() }
  catch { return false }
}

function visibleName(name: string): boolean {
  return !name.startsWith('.') && !unsafeLabel.test(name)
}

async function hasGitMarker(path: string): Promise<boolean> {
  const marker = await lstat(join(path, '.git')).catch(() => undefined)
  return marker?.isDirectory() === true || marker?.isFile() === true
}

// 即使存在空的 .git 目录，Git 也可能继续向上找到父仓库。
async function isGitRoot(path: string): Promise<boolean> {
  const result = await exec('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeout: 5000 }).catch(() => undefined)
  return result?.stdout.replace(/\r?\n$/, '') === path
}

async function children(root: string): Promise<string[]> {
  const names: string[] = []
  try {
    const dir = await opendir(root)
    let visited = 0
    for await (const entry of dir) {
      if (entry.isDirectory() && visibleName(entry.name)) names.push(entry.name)
      if (++visited >= MAX_ROOT_ENTRIES) break
    }
  } catch { return [] }
  return names.sort()
}

/** 本机指定的真实路径优先于自动发现，二者都逐项复核，失效或被换成链接的目录单独跳过。 */
export async function discoverWorkspaceDirs(
  roots: string[], fixed: WorkerDir[], previous: WorkerDir[] = [], localPaths: readonly string[] = [],
): Promise<WorkerDir[]> {
  if ((!roots.length && !localPaths.length) || fixed.length >= MAX_DIRS) return fixed
  const ready = (await Promise.all(roots.map(async root => (await isSameDirectory(root) ? root : undefined))))
    .filter((root): root is string => root !== undefined)
  const home = await realpath(homedir())
  const dirs = [...fixed]
  const seen = new Set(dirs.map(dir => dir.path))
  async function add(path: string, prior?: WorkerDir) {
    if (dirs.length >= MAX_DIRS || seen.has(path) || !await isSameDirectory(path)) return
    const label = directoryLabel(home, path)
    if (label.length > 200 || unsafeLabel.test(label)) return
    // 新目录先复用原有工作目录校验，不能选成 Agent 的配置目录。
    if (!await workerDirectories(path).then(({ cwd }) => cwd === path, () => false)) return
    // 下一级目录可能只是上层仓库里的子目录，不能借它创建整个上层仓库的 worktree。
    const git = await hasGitMarker(path) && (prior?.git === true || await isGitRoot(path))
    seen.add(path)
    dirs.push(prior?.git === git ? prior : { ...await describe(path, label, git), discovered: true })
  }
  for (const path of localPaths) {
    if (dirs.length >= MAX_DIRS) break
    await add(path, previous.find(dir => dir.path === path))
  }
  for (const dir of previous) {
    if (ready.includes(dirname(dir.path)) && visibleName(basename(dir.path))) await add(dir.path, dir)
  }
  for (const root of ready) {
    if (dirs.length >= MAX_DIRS) break
    for (const name of await children(root)) {
      if (dirs.length >= MAX_DIRS) break
      await add(join(root, name))
    }
  }
  return dirs
}

const hasCommit = (path: string, commit: string) => exec('git', ['-C', path, 'cat-file', '-e', `${commit}^{commit}`], { timeout: 5000 }).then(() => true, () => false)
/** 不弹窗、不问密码：机主平时能拉的仓库才拉得动，拉不动就当没有。不改 GIT_SSH_COMMAND，那会盖掉仓库自己的 core.sshCommand。 */
const fetchLatest = (path: string) => exec('git', ['-C', path, 'fetch', '--quiet'], {
  timeout: FETCH_MS,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', SSH_ASKPASS: 'false', SSH_ASKPASS_REQUIRE: 'force' },
}).catch(() => {})

/**
 * 写代码的作业没指定目录时，由设备自己找：带基线提交的，挑含有这个提交的仓库（主目录优先），
 * 都没有就先拉一次最新代码再找；不带基线的挑第一个 Git 仓库。
 */
export async function pickRepoDir(project: string, dirs: WorkerDir[] = [], dirId?: string, baseCommit?: string): Promise<string | undefined> {
  const repos = dirs.filter(dir => dir.git && (dirId === undefined || dir.id === dirId)).sort((a, b) => Number(b.path === project) - Number(a.path === project))
  if (!baseCommit) return repos[0]?.id
  const find = async () => { for (const repo of repos) if (await hasCommit(repo.path, baseCommit)) return repo.id }
  const found = await find() ?? (await Promise.all(repos.map(repo => fetchLatest(repo.path))), await find())
  if (found) return found
  throw new Error(repos.length ? `设备上没有基线提交 ${baseCommit.slice(0, 8)}（拉取后看过 ${repos.map(repo => repo.label).join('、')}）。把这个提交推送到远端仓库，或给 Link 用 --dir 加上对应的仓库`
    : '设备上没有 Git 仓库目录。给 Link 用 --dir 加上要改代码的仓库')
}

/** 上报之后目录可能被移走或换成链接，启动作业前再核一次真实路径。 */
export async function resolveWorkerDir(project: string, dirs: WorkerDir[] | undefined, dirId?: string, worktree = false): Promise<string | undefined> {
  const dir = dirs?.find(item => item.id === dirId)
  const path = dirId === undefined ? project : dir?.path
  if (!path || !await isSameDirectory(path)) return undefined
  if (worktree && dir?.discovered && (!dir.git || !await hasGitMarker(path) || !await isGitRoot(path))) return undefined
  return path
}
