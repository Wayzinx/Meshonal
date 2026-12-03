import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { allocateWorktreePorts, captureHiddenCheckpoint, deleteHiddenCheckpoint, releaseWorktreePorts, restoreHiddenCheckpoint, runWorktreeTeardown } from './checkpoints.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('docs/design/40 Hidden Git Refs 原子检查点与 Worktree 端口段/Teardown', () => {
  it('Hidden Git Refs 捕获并回退工作区改动且不污染分支 git log', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'meshonal-ckpt-'))
    dirs.push(repo)
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
    git('init')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@example.com')
    await writeFile(join(repo, 'app.ts'), 'export const v = 1\n')
    git('add', '.')
    git('commit', '-m', 'init')
    const headBefore = git('rev-parse', 'HEAD')
    const logCountBefore = git('rev-list', '--count', 'HEAD')

    // 未暂存改动 + 新建文件也能被 Hidden Ref 捕获
    await writeFile(join(repo, 'app.ts'), 'export const v = 2\n')
    await writeFile(join(repo, 'draft.txt'), 'before-node\n')
    const pre = await captureHiddenCheckpoint({ worktreePath: repo, runId: 'run-1', nodeId: 'dev', phase: 'pre' })
    expect(pre.ref).toBe('refs/meshonal/checkpoints/run-1/dev/pre')
    // 业务分支 HEAD 和提交数完全未受污染
    expect(git('rev-parse', 'HEAD')).toBe(headBefore)
    expect(git('rev-list', '--count', 'HEAD')).toBe(logCountBefore)

    // 恢复工作树不会把快照中的内容带进用户后续暂存的改动。
    await writeFile(join(repo, 'app.ts'), 'export const v = 3\n')
    git('add', 'app.ts')
    const stagedBefore = git('diff', '--cached')
    await writeFile(join(repo, 'app.ts'), 'export const v = 999\n')
    await writeFile(join(repo, 'junk.tmp'), 'noise\n')
    await restoreHiddenCheckpoint(repo, pre.ref)

    expect(git('diff', '--cached')).toBe(stagedBefore)
    expect(await readFile(join(repo, 'app.ts'), 'utf8')).toBe('export const v = 2\n')
    expect(await readFile(join(repo, 'draft.txt'), 'utf8')).toBe('before-node\n')
    await expect(readFile(join(repo, 'junk.tmp'), 'utf8')).rejects.toThrow()

    await deleteHiddenCheckpoint(repo, pre.ref)
  })

  it('Worktree 端口段互不重叠分配、释放复用与 teardown 执行', async () => {
    const repoCfg = { id: 'web-app', path: '.', defaultBranch: 'main', portRange: { start: 4100, count: 20 }, teardown: 'echo cleaned > teardown.flag' }
    const s1 = allocateWorktreePorts(repoCfg, 'wt-1', 10)!
    const s2 = allocateWorktreePorts(repoCfg, 'wt-2', 10)!
    expect(s1.base).toBe(4100)
    expect(s1.end).toBe(4109)
    expect(s2.base).toBe(4110)
    expect(s2.end).toBe(4119)
    expect(() => allocateWorktreePorts(repoCfg, 'wt-3', 10)).toThrow('端口段已耗尽')

    releaseWorktreePorts('web-app', 'wt-1')
    const s3 = allocateWorktreePorts(repoCfg, 'wt-3', 10)!
    expect(s3.base).toBe(4100)
    releaseWorktreePorts('web-app', 'wt-2')
    releaseWorktreePorts('web-app', 'wt-3')

    const dir = await mkdtemp(join(tmpdir(), 'meshonal-td-'))
    dirs.push(dir)
    const td = await runWorktreeTeardown(repoCfg, dir)
    expect(td?.ok).toBe(true)
    expect((await readFile(join(dir, 'teardown.flag'), 'utf8')).trim()).toBe('cleaned')
  })
})
