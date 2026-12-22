import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { systemWrite, WriteGuard } from './guard.js'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})

it('工作树哈希缓存只重读变化文件，忽略 .git 内部文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-guard-cache-'))
  const dir = join(root, '.meshonal/worktrees/run-x/integration')
  try {
    await mkdir(join(dir, '.git'), { recursive: true })
    await writeFile(join(dir, 'a.txt'), 'a'); await writeFile(join(dir, 'b.txt'), 'b')
    const guard = new WriteGuard(root)
    const read = vi.mocked(readFile)
    const finish = await guard.begin({ profile: [] })
    read.mockClear()
    await writeFile(join(dir, '.git/index'), 'metadata')
    expect((await finish()).paths).toEqual([])
    const next = await guard.begin({ profile: [] })
    await systemWrite(root, ['.meshonal/worktrees/**'], async () => {})
    expect(read.mock.calls.filter(([file]) => String(file).startsWith(dir))).toEqual([])
    await writeFile(join(dir, 'a.txt'), 'changed')
    expect((await next()).paths).toEqual(['.meshonal/worktrees/run-x/integration/a.txt'])
    expect(read.mock.calls.filter(([file]) => String(file).startsWith(dir)).map(([file]) => file)).toEqual([join(dir, 'a.txt')])
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('节点执行期间人经 file.write 改空间文件、管家落自己的运行态，都不算到 agent 头上；绕开命令直接写的仍然报告', async () => {
  const { initProject } = await import('../store/project.js')
  const { writeSpaceFile } = await import('../commands/crud-commands.js')
  const root = await mkdtemp(join(tmpdir(), 'meshonal-guard-human-'))
  try {
    const stores = await initProject(root)
    await mkdir(join(root, 'agents'), { recursive: true })
    await writeFile(join(root, 'agents/pm.md'), '旧配置')
    const guard = new WriteGuard(root)
    const finish = await guard.begin({ profile: ['requirements/**'] })
    // 人批准了管家提案：角色文件走 file.write 命令，管家同时记自己的提案、撤销和动态。
    await writeSpaceFile(stores, { path: 'agents/pm.md', content: '新配置' })
    await mkdir(join(root, '.meshonal/space-steward/proposals'), { recursive: true })
    await writeFile(join(root, '.meshonal/space-steward/proposals/p1.json'), '{}')
    await writeFile(join(root, '.meshonal/space-steward/feed.jsonl'), '{}\n')
    await mkdir(join(root, '.meshonal/steward/alice/threads'), { recursive: true })
    await writeFile(join(root, '.meshonal/steward/alice/threads/t1.jsonl'), '{}\n')
    await mkdir(join(root, '.meshonal/workflow-revisions/demo'), { recursive: true })
    await writeFile(join(root, '.meshonal/workflow-revisions/demo/log.jsonl'), '{}\n')
    await writeFile(join(root, '.meshonal/workflow-revisions/demo/rev1.ts'), 'export default {}')
    // 没经过命令的写入无法证明是谁写的，照旧报告。
    await writeFile(join(root, 'agents/dev.md'), '来路不明')
    expect((await finish()).paths).toEqual(['agents/dev.md'])
    expect(await readFile(join(root, 'agents/pm.md'), 'utf8')).toBe('新配置')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('别的节点正在登记产物、临时文件还没改名：按它要写的那个文件判；声明之外的临时文件照旧报告', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-guard-temp-'))
  const half = '.0123456789abcdef.tmp'
  try {
    const guard = new WriteGuard(root)
    const finish = await guard.begin({ profile: [] })
    await guard.system(['report.md'], async () => {
      await writeFile(join(root, `report.md${half}`), '半成品')
      await writeFile(join(root, `other.md${half}`), '来路不明')
      expect((await finish()).paths).toEqual([`other.md${half}`])
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('拍初始快照时有并发写入刚好收尾：不把它写到一半的样子当基线，再算成这个 agent 改的', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-guard-baseline-'))
  try {
    const guard = new WriteGuard(root)
    await writeFile(join(root, 'report.md'), '旧')
    let opened!: () => void
    const snapshotting = new Promise<void>((resolve) => { opened = resolve })
    let done!: Promise<void>
    // 快照刚读完旧内容，另一个节点就写完并收尾
    vi.mocked(readFile).mockImplementationOnce((async (file: string) => {
      const old = Buffer.from('旧')
      expect(file).toBe(join(root, 'report.md'))
      opened()
      await done
      return old
    }) as unknown as typeof readFile)
    done = guard.system(['report.md'], async () => { await snapshotting; await writeFile(join(root, 'report.md'), '新') })
    const finish = await guard.begin({ profile: [] })
    expect((await finish()).paths).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('已成功或已取消的运行不再核对工作树；失败的、说不清来历的照看；哈希在进程内共享', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-guard-settled-'))
  const tree = (run: string) => join(root, '.meshonal/worktrees', run, 'code')
  try {
    for (const [run, status] of [['run-ok', 'succeeded'], ['run-off', 'cancelled'], ['run-bad', 'failed'], ['run-now', 'running'], ['run-lost', undefined]] as const) {
      await mkdir(tree(run), { recursive: true })
      await writeFile(join(tree(run), 'a.txt'), '原文')
      if (!status) continue
      await mkdir(join(root, '.meshonal/runs', run), { recursive: true })
      await writeFile(join(root, '.meshonal/runs', run, 'state.json'), JSON.stringify({ runId: run, status, nodes: {} }))
    }
    const read = vi.mocked(readFile)
    const touched = () => read.mock.calls.map(([file]) => String(file)).filter((file) => file.endsWith('a.txt')).sort()
    read.mockClear()
    const first = await new WriteGuard(root).begin({ profile: [] })
    expect(touched()).toEqual(['run-bad', 'run-lost', 'run-now'].map((run) => join(tree(run), 'a.txt')))
    read.mockClear()
    const second = await new WriteGuard(root).begin({ profile: [] })
    expect(touched()).toEqual([])
    // 执行期间跑完的运行：开窗时还在看，收尾时用同一个范围，不会把它的文件当成被删掉
    await writeFile(join(root, '.meshonal/runs/run-now/state.json'), JSON.stringify({ runId: 'run-now', status: 'succeeded', nodes: {} }))
    const third = await new WriteGuard(root).begin({ profile: [] })
    await systemWrite(root, ['.meshonal/worktrees/**'], async () => { await writeFile(join(tree('run-now'), 'a.txt'), '平台写的') })
    for (const run of ['run-ok', 'run-bad']) await writeFile(join(tree(run), 'a.txt'), '改了')
    for (const finish of [first, second, third]) expect((await finish()).paths).toEqual(['.meshonal/worktrees/run-bad/code/a.txt'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('给得出工具起止时间时按改动时刻分：没有工具在跑时变的归到别人，已删除的没有时刻可查照旧报告', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-guard-idle-'))
  try {
    await writeFile(join(root, 'gone.txt'), '原文')
    const guard = new WriteGuard(root)
    const finish = await guard.begin({ profile: [] })
    await writeFile(join(root, 'late.txt'), '内容')
    await rm(join(root, 'gone.txt'))
    expect(await finish(() => true)).toEqual({ paths: ['gone.txt'], foreign: ['late.txt'], action: 'flagged', ambiguous: false })
    const again = await guard.begin({ profile: [] })
    await writeFile(join(root, 'late.txt'), '又改了')
    expect(await again(() => false)).toEqual({ paths: ['late.txt'], action: 'flagged', ambiguous: false })
  } finally { await rm(root, { recursive: true, force: true }) }
})
