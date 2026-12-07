import { isUtf8 } from 'node:buffer'
import { listFiles } from '@meshonal/core/glob'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { promisify } from 'node:util'
import { inside } from './worker-harness.js'

const execFileAsync = promisify(execFile)
const MAX_DIFF_BYTES = 240 * 1024
const MAX_ARTIFACTS_BYTES = 500 * 1024

export interface JobFile { path: string; content: string }

export interface PreparedWorkspace {
  cwd: string
  mode: 'shared' | 'worktree'
  inputDir?: string
  promptSuffix: string
  collect(expectedOutputs?: string[]): Promise<{ artifacts?: JobFile[]; gitDiff?: string; changedFiles?: string[] }>
  cleanup(): Promise<void>
}

function safeRel(raw: string): string | undefined {
  const normalized = normalize(raw.replaceAll('\\', '/'))
  if (!normalized || isAbsolute(normalized) || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('\0')) {
    return undefined
  }
  return normalized
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], { timeout: 5_000 })
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

async function gitChanges(cwd: string, base?: string): Promise<{ changedFiles?: string[]; gitDiff?: string }> {
  if (!base) return {}
  const index = join(dirname(cwd), `.meshonal-index-${randomUUID()}`)
  const env = { PATH: process.env.PATH, GIT_INDEX_FILE: index, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = async (...args: string[]) => (await execFileAsync('git', ['-C', cwd, ...args], { env, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })).stdout
  try {
    await git('read-tree', base)
    await git('add', '-A', '--', '.', ':(exclude).agents/skills', ':(exclude).claude/skills')
    const gitDiff = await git('diff', '--cached', '--no-renames', '--binary', '--no-ext-diff', '--no-textconv', base, '--')
    if (Buffer.byteLength(gitDiff) > MAX_DIFF_BYTES) throw new Error('远端代码改动超过完整回流的大小限制')
    const changedFiles = (await git('diff', '--cached', '--name-only', '-z', '--no-renames', base, '--')).split('\0').filter(Boolean)
    return { gitDiff, changedFiles: changedFiles.slice(0, 500) }
  } finally { await rm(index, { force: true }) }
}

async function collectArtifacts(roots: string[], expectedOutputs?: string[]): Promise<JobFile[] | undefined> {
  if (!expectedOutputs?.length) return undefined
  const files: JobFile[] = []
  let total = 0
  const seen = new Set<string>()
  const patterns = expectedOutputs.map(safeRel).filter((p): p is string => !!p)
  for (const root of roots) {
    const realRoot = await realpath(root)
    const wild = patterns.filter(p => /[*?]/.test(p))
    const candidates = [...patterns.filter(p => !/[*?]/.test(p)), ...(wild.length ? await listFiles(realRoot, wild, { ignore: ['**/.git', '**/node_modules', '**/.meshonal'] }) : [])]
    for (const rel of candidates) {
      if (seen.has(rel)) continue
      const abs = await realpath(join(realRoot, rel)).catch(() => undefined)
      if (!abs || !inside(realRoot, abs)) continue
      const data = await readFile(abs)
      if (!isUtf8(data) || data.includes(0)) throw new Error(`远端产物暂不支持二进制文件：${rel}`)
      total += data.length
      if (total > MAX_ARTIFACTS_BYTES) throw new Error('远端产物超过回传大小限制')
      files.push({ path: rel, content: data.toString('utf8') })
      seen.add(rel)
    }
  }
  return files.length ? files : undefined
}

/**
 * 为远端作业准备执行目录：
 * - worktree 模式（参考 Orca）：在项目外 ~/.meshonal-link/worktrees/<node>/<job> 创建隔离 git worktree，任务结束后采集 diff 与产出并清理；
 * - shared 模式：直接在绑定目录执行。
 */
export async function prepareJobWorkspace(options: {
  projectDir: string
  home: string
  nodeId: string
  jobId: string
  requestedMode?: 'shared' | 'worktree'
  defaultWorktree?: boolean
  inputs?: JobFile[]
  expectedOutputs?: string[]
  baseCommit?: string
  /** 设备会话（docs/design/46 §6）：worktree 模式下同一会话的各轮复用同一个 worktree，结束后不删，改动留给机主处理。 */
  sessionKey?: string
}): Promise<PreparedWorkspace> {
  const explicitWorktree = options.requestedMode === 'worktree' || options.baseCommit !== undefined
  const wantWorktree = explicitWorktree || (options.requestedMode === undefined && options.defaultWorktree === true)
  const canWorktree = wantWorktree && await isGitRepo(options.projectDir)
  if (explicitWorktree && !canWorktree) throw new Error('作业要求 Git worktree，但绑定目录不是 Git 工作树')
  if (options.baseCommit && !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(options.baseCommit)) throw new Error('作业基线不合法')
  const safeNode = options.nodeId.replace(/[^A-Za-z0-9._-]/g, '_')
  const safeJob = options.jobId.replace(/[^A-Za-z0-9._-]/g, '_')
  const baseRoot = process.env.MESHONAL_LINK_DIR ?? join(options.home, '.meshonal-link')
  const session = options.sessionKey?.replace(/[^A-Za-z0-9._-]/g, '_')
  const worktreeDir = session ? join(baseRoot, 'sessions', safeNode, session) : join(baseRoot, 'worktrees', safeNode, safeJob)
  const scratchRoot = join(baseRoot, 'job-files', safeNode, safeJob)

  let cwd = options.projectDir
  let mode: 'shared' | 'worktree' = 'shared'
  let createdWorktree = false
  if (canWorktree) {
    // git worktree 的 .git 是个文件；家目录本身是 Git 仓库时 isGitRepo 会误判，只认这个
    const reuse = session && (await lstat(join(worktreeDir, '.git')).catch(() => undefined))?.isFile()
    if (!reuse) {
      await mkdir(dirname(worktreeDir), { recursive: true, mode: 0o700 })
      await rm(worktreeDir, { recursive: true, force: true }).catch(() => {})
      await execFileAsync('git', ['-C', options.projectDir, 'worktree', 'add', '--detach', worktreeDir, options.baseCommit ?? 'HEAD'], { timeout: 30_000 })
    }
    cwd = await realpath(worktreeDir)
    mode = 'worktree'
    createdWorktree = !session
  }

  const base = canWorktree
    ? (await execFileAsync('git', ['-C', cwd, 'rev-parse', '--verify', 'HEAD'], { timeout: 5_000 })).stdout.trim() : undefined
  let inputDir: string | undefined
  let outputDir: string | undefined
  const notes: string[] = []
  if (options.inputs?.length) {
    await mkdir(scratchRoot, { recursive: true, mode: 0o700 })
    inputDir = await mkdtemp(join(scratchRoot, 'inputs-'))
    const written: string[] = []
    for (const file of options.inputs) {
      const rel = safeRel(file.path)
      if (!rel || rel !== file.path) throw new Error(`下发输入路径不合法：${file.path}`)
      const target = resolve(inputDir, rel)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.content, { flag: 'wx', mode: 0o444 })
      written.push(`${rel} → ${target}`)
    }
    if (written.length) notes.push(`【远端下发输入文件】\n${written.join('\n')}`)
  }
  if (options.expectedOutputs?.length) {
    outputDir = join(scratchRoot, 'outputs')
    await mkdir(outputDir, { recursive: true, mode: 0o700 })
    notes.push(`【需要交付的产物文件】\n请将以下相对路径写入工作目录（${cwd}）或产物目录（${outputDir}）：${options.expectedOutputs.join('、')}`)
  }

  return {
    cwd,
    mode,
    inputDir,
    promptSuffix: notes.length ? `\n\n${notes.join('\n\n')}` : '',
    async collect(expectedOutputs) {
      const targets = expectedOutputs ?? options.expectedOutputs
      const [artifacts, git] = await Promise.all([
        collectArtifacts(outputDir ? [outputDir, cwd] : [cwd], targets),
        gitChanges(cwd, base),
      ])
      return {
        ...(artifacts ? { artifacts } : {}),
        ...(git.gitDiff !== undefined ? { gitDiff: git.gitDiff } : {}),
        ...(git.changedFiles ? { changedFiles: git.changedFiles } : {}),
      }
    },
    async cleanup() {
      if (createdWorktree) {
        await execFileAsync('git', ['-C', options.projectDir, 'worktree', 'remove', '--force', worktreeDir], { timeout: 15_000 }).catch(() => {})
        await rm(worktreeDir, { recursive: true, force: true }).catch(() => {})
      }
      if (inputDir || outputDir) {
        await rm(scratchRoot, { recursive: true, force: true }).catch(() => {})
      }
    },
  }
}
