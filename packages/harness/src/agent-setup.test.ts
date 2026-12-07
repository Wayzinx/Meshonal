import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runProcess } from './process.js'
import { AGENT_SETUP, agentSearchPath, agentSecretEnv, agentSecretName, describeInstall, managedAgentsDir } from './agent-setup.js'
import { createHarnesses } from './index.js'

vi.mock('./process.js', async importOriginal => ({ ...await importOriginal<typeof import('./process.js')>(), runProcess: vi.fn(async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 })) }))

const dirs: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
async function temp() { const dir = await mkdtemp(join(tmpdir(), 'meshonal-setup-')); dirs.push(dir); return dir }

it('密钥按 agent 隔开存：provider 的 ANTHROPIC_API_KEY 不会注入 Claude Code，只认给它填的那一把', async () => {
  const dir = await temp()
  await writeFile(join(dir, 'secrets.json'), JSON.stringify({ ANTHROPIC_API_KEY: 'provider-key', [agentSecretName('dsh', 'DEEPSEEK_API_KEY')]: 'ds-key' }))
  vi.stubEnv('MESHONAL_SECRETS_FILE', join(dir, 'secrets.json'))
  expect(agentSecretName('gemini-cli', 'GEMINI_API_KEY')).toBe('MESHONAL_GEMINI_CLI_GEMINI_API_KEY')
  expect(agentSecretEnv('dsh')).toEqual({ DEEPSEEK_API_KEY: 'ds-key' })
  expect(agentSecretEnv('claude-code')).toEqual({})
  expect(agentSecretEnv('codex')).toEqual({})
  // 注册表把它带进 dsh 的环境，别的 agent 拿不到
  const harnesses = createHarnesses({})
  expect(JSON.stringify(harnesses)).not.toContain('ds-key')
})

it('PATH：原 PATH 在前，Meshonal 装的目录和存在的用户级目录补在后面，不重复', async () => {
  const dir = await temp()
  await mkdir(join(dir, 'bin'))
  vi.stubEnv('MESHONAL_AGENTS_DIR', dir)
  const path = agentSearchPath({ ...process.env, PATH: ['/usr/bin', join(dir, 'bin')].join(delimiter) }).split(delimiter)
  expect(path.slice(0, 2)).toEqual(['/usr/bin', join(dir, 'bin')])
  expect(path.filter(item => item === join(dir, 'bin'))).toHaveLength(1)
  expect(agentSearchPath({ ...process.env, PATH: '/usr/bin' }).split(delimiter)).toContain(join(dir, 'bin'))
})

it('声明式 CLI 的探测和执行都使用设备搜索路径，显式 PATH 仍优先', async () => {
  const dir = await temp(); await mkdir(join(dir, 'bin')); vi.stubEnv('MESHONAL_AGENTS_DIR', dir)
  const custom = { id: 'my-cli', kind: 'cli' as const, command: ['my-cli'], output: { format: 'text' as const } }
  for (const env of [undefined, { PATH: '/explicit/bin' }]) {
    const h = createHarnesses({ config: { project: { name: 'fixture' }, workflows: [], harnesses: [{ ...custom, env }] } })['my-cli']!
    for (const check of [() => h.available(), () => h.run({ prompt: 'fixture', cwd: dir }, () => {})]) {
      await check()
      const path = vi.mocked(runProcess).mock.calls.at(-1)![2].env?.PATH
      if (env) expect(path).toBe(env.PATH)
      else expect(path?.split(delimiter)).toContain(join(dir, 'bin'))
    }
  }
})

it('配方：每个内置 CLI 都有安装方式或手动说明；npm 装进 Meshonal 自己的前缀，脚本只用 https', () => {
  for (const [id, spec] of Object.entries(AGENT_SETUP)) {
    expect(spec.install.length > 0 || Boolean(spec.manual), id).toBe(true)
    for (const recipe of spec.install) if (recipe.kind === 'script') expect(recipe.url.startsWith('https://'), id).toBe(true)
  }
  expect(describeInstall({ kind: 'npm', package: '@google/gemini-cli' }, { MESHONAL_AGENTS_DIR: '/x' })).toBe('npm install -g --prefix /x @google/gemini-cli')
  expect(managedAgentsDir({})).toMatch(/\.meshonal[/\\]agents$/)
})

it('适配器建好之后才填的 Key、才装进 Meshonal 目录的 agent，下一次调用就生效，不用重启', async () => {
  const dir = await temp()
  vi.stubEnv('MESHONAL_SECRETS_FILE', join(dir, 'secrets.json'))
  vi.stubEnv('MESHONAL_AGENTS_DIR', join(dir, 'agents'))
  const gemini = createHarnesses({})['gemini-cli']!
  await writeFile(join(dir, 'secrets.json'), JSON.stringify({ [agentSecretName('gemini-cli', 'GEMINI_API_KEY')]: 'later-key' }))
  await mkdir(join(dir, 'agents', 'bin'), { recursive: true })
  await gemini.available()
  const env = vi.mocked(runProcess).mock.calls.at(-1)![2].env!
  expect(env.GEMINI_API_KEY).toBe('later-key')
  expect(env.PATH!.split(delimiter)).toContain(join(dir, 'agents', 'bin'))
})
