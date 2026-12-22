import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { NodeContext, TestedCode } from '../types.js'
import { initProject } from '../store/project.js'
import { captureCode, isProductPath, productChunks, productPatchId, treeDrift, withTestedCode, workingTree } from './code-state.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8' }).trim()

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-tested-')); roots.push(root)
  const stores = await initProject(root)
  const app = join(root, 'app')
  await mkdir(join(app, 'src'), { recursive: true }); await mkdir(join(app, 'tests'))
  await writeFile(join(app, 'src/a.ts'), 'export const a = 1\n'); await writeFile(join(app, 'tests/a.test.ts'), 'test\n')
  git(app, 'init', '-q', '-b', 'main'); git(app, 'add', '.'); git(app, 'commit', '-q', '-m', 'base')
  const tree = join(root, '.meshonal/worktrees/run-1/integration')
  git(app, 'worktree', 'add', '-q', '-b', 'work', tree)
  stores.config.repos = [{ id: 'app', path: 'app', defaultBranch: 'main' }]
  await writeFile(join(root, 'meshonal.config.json'), JSON.stringify(stores.config))
  const workspaceDir = join(root, 'requirements/r-1'); await mkdir(join(workspaceDir, 'evidence'), { recursive: true })
  const logs: string[] = []
  const ctx = { projectDir: root, workspaceDir, log: (message: string) => { logs.push(message) } } as unknown as NodeContext
  return { root, stores, app, tree, ctx, logs, summary: join(workspaceDir, 'evidence/summary.json') }
}

it('产品代码不含测试、快照、文档和同步进来的技能', () => {
  expect(['src/a.ts', 'package.json', 'db/schema.sql', 'src/a.vue', 'src/pages/docs/viewer.tsx'].every(isProductPath)).toBe(true)
  expect(['src/a.test.ts', 'tests/run.mjs', 'src/__snapshots__/a.snap', 'README.md', 'docs/a.html', '.claude/skills/x/run.sh'].some(isProductPath)).toBe(false)
  const patch = ['diff --git a/src/a.ts b/src/a.ts\n+1\n', 'diff --git a/README.md b/README.md\n+1\n'].join('')
  expect([...productChunks(patch).keys()]).toEqual(['src/a.ts'])
  expect(productChunks('{"not":"a diff"}').size).toBe(0)
})

it('tree 含未提交和未跟踪的文件，不动工作树自己的 index', async () => {
  const f = await fixture()
  const clean = await workingTree(f.tree)
  expect(clean.tree).toBe(git(f.tree, 'rev-parse', 'HEAD^{tree}'))
  await writeFile(join(f.tree, 'src/b.ts'), 'new\n')
  const dirty = await workingTree(f.tree)
  expect(dirty).toMatchObject({ head: clean.head }); expect(dirty.tree).not.toBe(clean.tree)
  expect(git(f.tree, 'status', '--porcelain')).toBe('?? src/b.ts')
  // 在子目录里跑用例时，外面没提交的改动也要算进去
  expect(await workingTree(join(f.tree, 'tests'))).toEqual(dirty)
})

it('执行用例时记下仓库、提交和 tree；旧汇总先删掉，命令没产出就不盖章', async () => {
  const f = await fixture()
  await writeFile(join(f.tree, 'src/a.ts'), 'export const a = 2\n')
  await writeFile(f.summary, JSON.stringify({ cases: [{ id: 'old', status: 'passed' }] }))
  const result = await withTestedCode(f.ctx, f.tree, async () => { await writeFile(f.summary, JSON.stringify({ cases: [{ id: 'TC-1', status: 'passed' }] })); return 7 })
  expect(result).toBe(7)
  const saved = JSON.parse(await readFile(f.summary, 'utf8')) as { cases: unknown[]; tested: TestedCode }
  expect(saved.cases).toEqual([{ id: 'TC-1', status: 'passed' }])
  expect(saved.tested).toMatchObject({ repo: 'app', dir: '.meshonal/worktrees/run-1/integration', head: git(f.tree, 'rev-parse', 'HEAD'), tree: (await workingTree(f.tree)).tree })
  expect(saved.tested.patchId).toMatch(/^[a-f0-9]{40}$/); expect(saved.tested.treeAfter).toBeUndefined()

  await withTestedCode(f.ctx, f.tree, async () => {})
  await expect(readFile(f.summary)).rejects.toMatchObject({ code: 'ENOENT' })
  await withTestedCode(f.ctx, f.ctx.workspaceDir, async () => { await writeFile(f.summary, '{"cases":[]}') })
  expect(JSON.parse(await readFile(f.summary, 'utf8'))).toEqual({ cases: [] })
  expect(f.logs).toEqual([expect.stringContaining('没有记下被测提交')])
})

it('执行后改了产品代码才算过期；测试、文档和用例命令自己生成的文件不算', async () => {
  const f = await fixture()
  await withTestedCode(f.ctx, f.tree, async () => {
    await writeFile(join(f.tree, 'report.json'), '{}')
    await writeFile(f.summary, '{"cases":[]}')
  })
  const { tested } = JSON.parse(await readFile(f.summary, 'utf8')) as { tested: TestedCode }
  expect(tested.treeAfter).toBeDefined()
  expect(await treeDrift(f.stores, tested)).toBeUndefined()
  await writeFile(join(f.tree, 'tests/a.test.ts'), 'more\n'); await writeFile(join(f.tree, 'NOTES.md'), 'x')
  expect(await treeDrift(f.stores, tested)).toBeUndefined()
  await writeFile(join(f.tree, 'src/a.ts'), 'export const a = 3\n')
  expect(await treeDrift(f.stores, tested)).toBe(`用例测的是 ${tested.head.slice(0, 7)}，之后又改了 src/a.ts`)
  // 被测的 tree 已被 git 清掉：退回比改动指纹
  const gone = { ...tested, treeAfter: undefined, tree: '0'.repeat(40) }
  expect(await treeDrift(f.stores, gone)).toContain('之后代码有变化')
  const now = await workingTree(f.tree)
  expect(await treeDrift(f.stores, { ...gone, patchId: await productPatchId(f.tree, 'main', now.tree) })).toBeUndefined()
  await rm(f.tree, { recursive: true, force: true })
  expect(await treeDrift(f.stores, tested)).toBeUndefined()
})

it('改动指纹跟着产品代码走：提交、变基、只补测试都不变', async () => {
  const f = await fixture()
  await writeFile(join(f.tree, 'src/a.ts'), 'export const a = 2\n')
  const before = await captureCode(f.stores, f.tree)
  git(f.tree, 'commit', '-qam', 'change'); await writeFile(join(f.tree, 'tests/a.test.ts'), 'more\n')
  await writeFile(join(f.app, 'other.ts'), 'x\n'); git(f.app, 'add', '.'); git(f.app, 'commit', '-qm', 'main moves'); git(f.tree, 'stash', '-q'); git(f.tree, 'rebase', '-q', 'main'); git(f.tree, 'stash', 'pop', '-q')
  const after = await captureCode(f.stores, f.tree)
  expect(after!.head).not.toBe(before!.head); expect(after!.tree).not.toBe(before!.tree)
  expect(after!.patchId).toBe(before!.patchId)
})
