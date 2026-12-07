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
    await mkdir(join(root, '.meshonal/workflow-revisions/demo'), { recursive: true })
    await writeFile(join(root, '.meshonal/workflow-revisions/demo/log.jsonl'), '{}\n')
    await writeFile(join(root, '.meshonal/workflow-revisions/demo/rev1.ts'), 'export default {}')
    // 没经过命令的写入无法证明是谁写的，照旧报告。
    await writeFile(join(root, 'agents/dev.md'), '来路不明')
    expect((await finish()).paths).toEqual(['agents/dev.md'])
    expect(await readFile(join(root, 'agents/pm.md'), 'utf8')).toBe('新配置')
  } finally { await rm(root, { recursive: true, force: true }) }
})
