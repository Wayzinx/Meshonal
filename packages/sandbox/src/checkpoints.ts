import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RepoBinding } from '@meshonal/core'
import { collect, launch } from './runtime.js'

const CHECKPOINT_PREFIX = 'refs/meshonal/checkpoints'

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'x'
}

export function checkpointRefName(runId: string, nodeId: string, phase: 'pre' | 'post'): string {
  return `${CHECKPOINT_PREFIX}/${sanitizeSegment(runId)}/${sanitizeSegment(nodeId)}/${phase}`
}

async function gitWithEnv(cwd: string, args: string[], extraEnv?: Record<string, string>): Promise<string> {
  const res = await collect(launch('git', ['-C', cwd, ...args], { env: extraEnv }), undefined, 60_000)
  if (res.code !== 0) throw new Error(`git ${args[0]} failed (exit ${res.code}): ${res.stderr.trim()}`)
  return res.stdout.trim()
}

/**
 * Hidden Git Refs 原子快照（docs/design/40 §3.4）：
 * 使用独立临时 GIT_INDEX_FILE 捕获完整工作区（含未暂存与未跟踪文件），
 * 写入 refs/meshonal/checkpoints/<run>/<node>/<phase>，绝不向用户业务分支新增任何提交。
 */
export async function captureHiddenCheckpoint(input: {
  worktreePath: string
  runId: string
  nodeId: string
  phase: 'pre' | 'post'
  excludePaths?: string[]
}): Promise<{ ref: string; commit: string; tree: string }> {
  const ref = checkpointRefName(input.runId, input.nodeId, input.phase)
  const tmpIndex = join(tmpdir(), `meshonal-idx-${randomUUID()}`)
  const head = await gitWithEnv(input.worktreePath, ['rev-parse', 'HEAD'])
  const env = {
    ...process.env,
    GIT_INDEX_FILE: tmpIndex,
    GIT_AUTHOR_NAME: 'Meshonal',
    GIT_AUTHOR_EMAIL: 'meshonal@localhost',
    GIT_COMMITTER_NAME: 'Meshonal',
    GIT_COMMITTER_EMAIL: 'meshonal@localhost',
  }
  try {
    await gitWithEnv(input.worktreePath, ['read-tree', head], env)
    const excluded = ['.agents/skills', '.claude/skills', ...(input.excludePaths ?? [])].map((p) => `:(exclude)${p}`)
    await gitWithEnv(input.worktreePath, ['add', '-A', '--', '.', ...excluded], env)
    const tree = await gitWithEnv(input.worktreePath, ['write-tree'], env)
    const commit = await gitWithEnv(
      input.worktreePath,
      ['commit-tree', tree, '-p', head, '-m', `meshonal checkpoint ${input.runId}/${input.nodeId}/${input.phase}`],
      env,
    )
    await gitWithEnv(input.worktreePath, ['update-ref', ref, commit])
    return { ref, commit, tree }
  } finally {
    await rm(tmpIndex, { force: true }).catch(() => {})
  }
}

/** 从 Hidden Git Ref 恢复工作区文件（不改变当前分支 HEAD，也不污染 git log）。 */
export async function restoreHiddenCheckpoint(worktreePath: string, ref: string): Promise<void> {
  if (!ref.startsWith(`${CHECKPOINT_PREFIX}/`)) throw new Error(`非法检查点引用：${ref}`)
  const tree = await gitWithEnv(worktreePath, ['rev-parse', '--verify', `${ref}^{tree}`])
  const tmpIndex = join(tmpdir(), `meshonal-restore-idx-${randomUUID()}`)
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
  try {
    const current = await gitWithEnv(worktreePath, ['write-tree'])
    await gitWithEnv(worktreePath, ['read-tree', current], env)
    await gitWithEnv(worktreePath, ['read-tree', '--reset', '-u', tree], env)
    // 以快照的跟踪清单清理新增文件，而不把快照里的草稿放进用户的暂存区。
    await gitWithEnv(worktreePath, ['clean', '-fd', '--exclude=.agents/skills', '--exclude=.claude/skills'], env)
  } finally {
    await rm(tmpIndex, { force: true })
  }
}

export async function deleteHiddenCheckpoint(worktreePath: string, ref: string): Promise<void> {
  if (!ref.startsWith(`${CHECKPOINT_PREFIX}/`)) return
  await collect(launch('git', ['-C', worktreePath, 'update-ref', '-d', ref]), undefined, 15_000)
}

/**
 * Worktree 端口段分配器（docs/design/40 §3.5）：
 * 为同一仓库并发运行的 worktree 分配互不重叠的端口区间（MESHONAL_PORT_BASE / MESHONAL_PORT_END）。
 */
const allocatedSlots = new Map<string, Map<string, { start: number; end: number }>>()

export function allocateWorktreePorts(
  repo: Pick<RepoBinding, 'id' | 'portRange'>,
  worktreeKey: string,
  portsPerSlot = 10,
): { base: number; end: number; env: Record<string, string> } | undefined {
  if (!repo.portRange || repo.portRange.count < 1) return undefined
  let repoMap = allocatedSlots.get(repo.id)
  if (!repoMap) {
    repoMap = new Map()
    allocatedSlots.set(repo.id, repoMap)
  }
  const existing = repoMap.get(worktreeKey)
  if (existing) {
    return {
      base: existing.start,
      end: existing.end,
      env: { MESHONAL_PORT_BASE: String(existing.start), MESHONAL_PORT_END: String(existing.end) },
    }
  }
  const stride = Math.max(1, Math.min(portsPerSlot, repo.portRange.count))
  const maxStart = repo.portRange.start + repo.portRange.count - stride
  const used = [...repoMap.values()]
  for (let start = repo.portRange.start; start <= maxStart; start += stride) {
    const end = start + stride - 1
    const overlaps = used.some((u) => !(end < u.start || start > u.end))
    if (!overlaps) {
      repoMap.set(worktreeKey, { start, end })
      return { base: start, end, env: { MESHONAL_PORT_BASE: String(start), MESHONAL_PORT_END: String(end) } }
    }
  }
  throw new Error(`仓库 ${repo.id} 的 worktree 端口段已耗尽（${repo.portRange.start}..${repo.portRange.start + repo.portRange.count - 1}）`)
}

export function releaseWorktreePorts(repoId: string, worktreeKey: string): void {
  allocatedSlots.get(repoId)?.delete(worktreeKey)
}

/** worktree 回收前执行 RepoBinding.teardown 脚本（失败仅记结果，不阻断 worktree 回收）。 */
export async function runWorktreeTeardown(repo: RepoBinding, worktreePath: string): Promise<{ ok: boolean; output: string } | undefined> {
  if (!repo.teardown?.trim()) return undefined
  const shell = process.platform === 'win32' ? 'cmd' : '/bin/sh'
  const args = process.platform === 'win32' ? ['/c', repo.teardown] : ['-c', repo.teardown]
  const res = await collect(launch(shell, args, { cwd: worktreePath }), undefined, 60_000)
  return { ok: res.code === 0, output: (res.stdout + res.stderr).trim().slice(0, 4000) }
}
