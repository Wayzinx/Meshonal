import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { prepareRemotePatch, remoteBase } from './remote-worktree.js'

let repo: string | undefined
afterEach(async () => { if (repo) await rm(repo, { recursive: true, force: true }) })

it('未获授权的补丁不触碰工作区，获授权的补丁写入修改与新文件并保留暂存区', async () => {
  const dir = repo = await mkdtemp(join(tmpdir(), 'meshonal-remote-patch-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  git('init', '-q')
  await writeFile(join(dir, 'app.txt'), 'before\n')
  git('add', 'app.txt')
  git('-c', 'user.name=Meshonal Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base')
  const base = await remoteBase(dir)
  await writeFile(join(dir, 'app.txt'), 'after\n')
  await writeFile(join(dir, 'new.txt'), 'new\n')
  git('add', 'app.txt', 'new.txt')
  const diff = git('diff', '--binary', '--cached', base)
  git('restore', '--source', base, '--staged', '--worktree', '--', 'app.txt', 'new.txt')
  await expect(prepareRemotePatch(dir, base, diff, ['app.txt'])).rejects.toThrow(/未授权/)
  expect(await readFile(join(dir, 'app.txt'), 'utf8')).toBe('before\n')
  await expect(readFile(join(dir, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  const prepared = await prepareRemotePatch(dir, base, diff, ['*.txt'])
  await prepared.apply()
  expect(await readFile(join(dir, 'app.txt'), 'utf8')).toBe('after\n')
  expect(await readFile(join(dir, 'new.txt'), 'utf8')).toBe('new\n')
  expect(git('diff', '--cached')).toBe('')
  await prepared.undo()
  expect(await readFile(join(dir, 'app.txt'), 'utf8')).toBe('before\n')
  await expect(readFile(join(dir, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
})
