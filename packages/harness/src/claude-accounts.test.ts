import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { claudeAccountLauncher, claudeAccountsDir, discoverClaudeAccounts } from './claude-accounts.js'
import { createHarnesses, harnessCommand } from './index.js'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
async function accounts(files: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-cca-')); dirs.push(dir)
  for (const file of files) file.endsWith('/') ? await mkdir(join(dir, file)) : await writeFile(join(dir, file), 'not-read')
  return dir
}

it('按文件名认账号：有 .env 是网关，只有 .token 是 OAuth；label/config/目录和怪名字不算', async () => {
  const dir = await accounts(['pro.token', 'pro.env', 'pro.config/', 'pro.label', 'max.token', 'max.config/', 'projects/', '.hidden.token', 'bad name.token'])
  expect(discoverClaudeAccounts(dir)).toEqual([{ name: 'max', mode: 'oauth' }, { name: 'pro', mode: 'gateway' }])
  expect(discoverClaudeAccounts(join(dir, 'missing'))).toEqual([])
})

it('目录：CLAUDE_ACCOUNTS_DIR 优先，MESHONAL_CLAUDE_ACCOUNTS=off 关闭', () => {
  expect(claudeAccountsDir({ CLAUDE_ACCOUNTS_DIR: '/x' })).toBe('/x')
  expect(claudeAccountsDir({ CLAUDE_ACCOUNTS_DIR: '/x', MESHONAL_CLAUDE_ACCOUNTS: 'off' })).toBeUndefined()
  expect(discoverClaudeAccounts(undefined)).toEqual([])
})

it('每个账号注册成 claude-code.<name>，经交互 shell 里的 cca 启动', async () => {
  const dir = await accounts(['max.token', 'pro.env'])
  const harnesses = createHarnesses({ claudeAccountsDir: dir })
  expect(Object.keys(harnesses).filter(id => id.startsWith('claude-code'))).toEqual(['claude-code', 'claude-code.max', 'claude-code.pro'])
  expect(harnesses['claude-code.max']!.displayName).toBe('Claude Code · max')
  expect(harnessCommand(harnesses['claude-code.pro']!)).toEqual(claudeAccountLauncher('pro'))
  expect(claudeAccountLauncher('max', '/bin/bash')).toEqual(['/bin/bash', '-ic', 'cca "$@"', 'cca', 'max'])
})
