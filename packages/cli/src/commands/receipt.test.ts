import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createEngine, gate, initProject, script, withTestedCode, type WorkflowDefinition } from '@meshonal/core'
import { main } from '../index.js'

const roots: string[] = []
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8' }).trim()
const put = async (root: string, path: string, content: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content) }

/** 一个真的跑过交付校验的运行，加一个假的 gh：正文存在文件里，最新提交由文件给。 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-receipt-cli-')); roots.push(root)
  const project = join(root, 'space'), app = join(project, 'app'), bin = join(root, 'bin')
  const stores = await initProject(project)
  await put(app, 'src/a.ts', 'export const a = 1\n')
  git(app, 'init', '-q', '-b', 'main'); git(app, 'add', '.'); git(app, 'commit', '-q', '-m', 'base')
  stores.config.repos = [{ id: 'app', path: 'app', defaultBranch: 'main' }]
  await writeFile(join(project, 'meshonal.config.json'), JSON.stringify(stores.config))
  const { id } = await stores.workspaces.createRequirement({ title: '回执' })
  const author = { type: 'human', id: 'pm' } as const
  await stores.workspaces.writeArtifact({ ref: { workspace: id, path: 'spec/spec.md' }, content: '- AC-1：能用', kind: 'spec', author, reason: '需求' })
  await stores.workspaces.writeArtifact({ ref: { workspace: id, path: 'cases/TC-1.json' }, content: JSON.stringify({ id: 'TC-1', covers: ['AC-1'] }), kind: 'case', author, reason: '用例' })
  const nodes = [
    script({ id: 'test', title: '执行用例', outputs: [{ path: 'evidence/**', kind: 'evidence' }], run: (ctx) => withTestedCode(ctx, app, async () => {
      await put(ctx.workspaceDir, 'evidence/summary.json', JSON.stringify({ cases: [{ id: 'TC-1', status: 'passed' }] }))
      await put(ctx.workspaceDir, 'evidence/TC-1/log.txt', 'ok')
    }) }),
    gate({ id: 'accept', title: '交付校验', needs: ['test'], inputs: [{ path: 'evidence/**' }], checks: [{ id: 'ac', kind: 'acceptance' }] }),
  ]
  const { runId } = await createEngine({ stores, knowledge: [], harnesses: {}, profiles: {} }).start({ requirementId: id, workflow: { id: 'w', title: '交付', version: '1', stages: [], nodes } as WorkflowDefinition })
  const body = join(root, 'body.md'), head = join(root, 'head.txt')
  await writeFile(body, '修复导出')
  await writeFile(head, git(app, 'rev-parse', 'HEAD'))
  await put(bin, 'gh', `#!${process.execPath}\nconst fs = require('node:fs')\nif (process.argv[3] === 'view') console.log(JSON.stringify({ body: fs.readFileSync(${JSON.stringify(body)}, 'utf8'), headRefOid: fs.readFileSync(${JSON.stringify(head)}, 'utf8'), url: 'https://github.com/acme/shop/pull/12' }))\nelse fs.writeFileSync(${JSON.stringify(body)}, fs.readFileSync(0, 'utf8'))\n`)
  await chmod(join(bin, 'gh'), 0o755)
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`)
  const run = async (...args: string[]) => {
    const out: string[] = []
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out.push(String(chunk)); return true })
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { out.push(String(chunk)); return true })
    try { return { code: await main([...args, '--project', project]), out: out.join('') } } finally { stdout.mockRestore(); stderr.mockRestore() }
  }
  return { root, app, stores, runId, body, head, run }
}

it('写进 PR、再核对：提交变了或数字被改过都对不上', async () => {
  const f = await fixture()
  const published = await f.run('receipt', 'publish', f.runId, '--pr', '12')
  expect(published).toMatchObject({ code: 0, out: expect.stringContaining('回执已写进 https://github.com/acme/shop/pull/12') })
  const written = await readFile(f.body, 'utf8')
  expect(written.startsWith('修复导出\n\n<details>')).toBe(true)
  expect((await f.stores.events.read(f.runId, { types: ['receipt.published'] }))[0]?.data).toMatchObject({ pr: 'https://github.com/acme/shop/pull/12', verified: true })
  expect(await f.run('receipt', 'verify', '--pr', '12')).toMatchObject({ code: 0, out: expect.stringContaining('和本机的运行记录逐项一致') })

  // 数字和页脚一起改：格式挑不出毛病，和运行记录一比就露馅
  await writeFile(f.body, written.replace('"testsPassed": 1', '"testsPassed": 70').replace('1 tests green', '70 tests green'))
  expect(await f.run('receipt', 'verify', '--pr', '12')).toMatchObject({ code: 1, out: expect.stringContaining('testsPassed：回执写的是 70，运行记录是 1') })

  // PR 上又推了新提交：旧回执作废，也不让往新提交上写
  await writeFile(f.body, written)
  await put(f.app, 'src/a.ts', 'export const a = 2\n'); git(f.app, 'commit', '-qam', 'more')
  await writeFile(f.head, git(f.app, 'rev-parse', 'HEAD'))
  expect(await f.run('receipt', 'verify', '--pr', '12')).toMatchObject({ code: 1, out: expect.stringContaining('提交 SHA 不匹配') })
  expect(await f.run('receipt', 'publish', f.runId, '--pr', '12')).toMatchObject({ code: 1, out: expect.stringContaining('的内容和跑用例时的不一样') })
  expect(await readFile(f.body, 'utf8')).toBe(written)
})

it('不用 gh 也能核对：正文放文件里，提交号自己给', async () => {
  const f = await fixture()
  const head = git(f.app, 'rev-parse', 'HEAD')
  const shown = await f.run('receipt', 'show', f.runId)
  expect(shown).toMatchObject({ code: 0, out: expect.stringContaining('AC 1/1, 1 tests green') })
  const file = join(f.root, 'mr.md')
  await writeFile(file, `MR 描述\n\n${shown.out}`)
  expect((await f.run('receipt', 'verify', '--body', file, '--head', head)).code).toBe(0)
  // 别人的机器上没有这次运行：只能核对格式和提交号，要说清楚
  await rm(join(f.stores.meshonalDir, 'runs', f.runId), { recursive: true })
  expect(await f.run('receipt', 'verify', '--body', file, '--head', head)).toMatchObject({ code: 0, out: expect.stringContaining('数字没有核对') })
})

it('参数不对时说清用法', async () => {
  const f = await fixture()
  for (const args of [['verify'], ['verify', '--pr', '12', '--head', 'abc'], ['verify', '--pr', '-x'], ['publish', f.runId], ['nope']]) expect((await f.run('receipt', ...args)).code).not.toBe(0)
  expect((await f.run('status', '--pr', '12')).out).toContain('--pr 不适用于 status')
})
