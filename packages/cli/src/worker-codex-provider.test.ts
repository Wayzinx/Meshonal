import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { codexFailure, codexProviderArgs } from './worker-codex-provider.js'
import { localCodex } from './worker-harness.js'
import { builtinInvocation } from './worker-builtins.js'
import { detectLocalAgents } from './worker-agents.js'

const config = `model_provider = "OpenAI" # 大小写敏感
model = "device-default"
approval_policy = "on-request"
[mcp_servers.not_forwarded]
command = "never-run"
[model_providers.OpenAI]
name = "My gateway"
base_url = 'https://gateway.example/v1'
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
[model_providers.unused]
base_url = "https://other.example"
experimental_bearer_token = "never-forward"
`

let root: string, home: string, cwd: string, bin: string, cfg: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'meshonal-codex-provider-')))
  home = join(root, 'home')
  cwd = join(root, 'project')
  bin = join(root, 'bin')
  cfg = join(home, '.codex', 'config.toml')
  await Promise.all([mkdir(dirname(cfg), { recursive: true }), mkdir(cwd), mkdir(bin)])
  vi.stubEnv('HOME', home)
  vi.stubEnv('CODEX_HOME', undefined)
  vi.stubEnv('MESHONAL_WORKER_CODEX_HOME', undefined)
  vi.stubEnv('MESHONAL_SECRETS_FILE', join(root, 'no-secrets'))
  vi.stubEnv('MESHONAL_AGENTS_DIR', join(root, 'tools'))
  vi.stubEnv('PATH', [bin, dirname(process.execPath)].join(delimiter))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const invoke = (readOnly: boolean) => builtinInvocation('codex', {
  cwd, readOnly, model: 'selected', prompt: 'test', effort: 'max',
  signal: new AbortController().signal, onEvent: () => {},
}, {})

it.each([true, false])('内置设备会话只导入当前网关，保留沙箱和显式模型。readOnly=%s', async readOnly => {
  await writeFile(cfg, config)
  const { args } = await invoke(readOnly)
  expect(args).toEqual(expect.arrayContaining(['--ignore-user-config', '--ignore-rules', '--disable', 'hooks', 'approval_policy="never"',
    readOnly ? 'read-only' : 'workspace-write', '--model', 'selected', 'model_reasoning_effort="max"', 'model_provider="OpenAI"',
    'model_providers.OpenAI.base_url="https://gateway.example/v1"', 'model_providers.OpenAI.requires_openai_auth=true',
    'model_providers.OpenAI.supports_websockets=false', 'model_providers.OpenAI.wire_api="responses"']))
  expect(args).toContain('tool_output_token_limit=16384')
  expect(args).toContainEqual(expect.stringMatching(/^developer_instructions=.*分段补读.*副作用/))
  expect(args.join(' ')).not.toMatch(/never-run|never-forward|device-default|on-request|other\.example/)
  expect(await readFile(cfg, 'utf8')).toBe(config)
})

it('经典 Worker 每次发起任务都检查当前地址，不传父进程密钥或模型无关配置', async () => {
  await writeFile(join(bin, 'codex'), `#!${process.execPath}
console.log(JSON.stringify([process.argv.slice(2),Object.keys(process.env)]))`, { mode: 0o700 })
  vi.stubEnv('OPENAI_API_KEY', 'not-inherited')
  vi.stubEnv('MESHONAL_TEAM_TOKEN', 'never-in-agent')
  const run = await localCodex(cwd)
  const request = async () => (await run('test', new AbortController().signal)).result
  expect(await request()).not.toContain('model_provider')
  await writeFile(cfg, config)
  const [args, keys] = JSON.parse(await request())
  expect(args).toContain('model="device-default"')
  expect(args).toContain('model_providers.OpenAI.base_url="https://gateway.example/v1"')
  expect(keys).not.toContain('OPENAI_API_KEY')
  expect(keys).not.toContain('MESHONAL_TEAM_TOKEN')
})

it('优先使用运维指定的配置目录，只读任务仍隔离规则，写入任务保留原有行为', async () => {
  const managed = join(root, 'managed')
  await mkdir(managed)
  await writeFile(join(managed, 'config.toml'), config)
  vi.stubEnv('MESHONAL_WORKER_CODEX_HOME', managed)
  expect((await invoke(true)).args).toContain('model_provider="OpenAI"')
  const writable = (await invoke(false)).args
  expect(writable).not.toContain('--ignore-user-config')
  expect(writable.join(' ')).not.toMatch(/tool_output_token_limit|developer_instructions/)
})

it('设备显式设置的单次工具预算优先，常规和自定义服务均只允许正整数，不导入其他指令', async () => {
  for (const provider of [config, '']) {
    await writeFile(cfg, 'tool_output_token_limit = 8_192 # device\ndeveloper_instructions = "do-not-copy"\n' + provider)
    const { args, stdin } = await invoke(true)
    expect(args.filter(arg => arg.startsWith('tool_output_token_limit='))).toEqual(['tool_output_token_limit=8192'])
    expect(args.join(' ')).not.toContain('do-not-copy')
    expect(stdin).toEqual('test')
  }
  expect(codexProviderArgs('tool_output_token_limit = 0')).toEqual([])
  expect(codexProviderArgs('tool_output_token_limit = "42"')).toEqual([])
  expect(codexProviderArgs('profile="device"\ntool_output_token_limit=123\n[profiles.device]\ntool_output_token_limit=4096')).toEqual(['-c', 'tool_output_token_limit=4096'])
})

it('并发受限的回执保持错误状态码，不泄漏原始重试详情', () => {
  const detail = codexFailure('Concurrency limit exceeded for user\nlast status: 429 Too Many Requests, request id: req-hidden')
  expect(detail).toContain('并发已达上限（429）')
  expect(detail).not.toContain('req-hidden')
  expect(codexFailure('line 429 failed')).toBe('line 429 failed')
})

it('默认服务保持不变，支持原生地址覆盖、配置档和注释', () => {
  expect(codexProviderArgs('model = "a"\n[model_providers.not_active]\nbase_url = "no"')).toEqual([])
  expect(codexProviderArgs('openai_base_url = "https://gateway.example/v1"')).toEqual(['-c', 'openai_base_url="https://gateway.example/v1"'])
  expect(codexProviderArgs(`profile = "dev"
[profiles.dev]
model_provider = 'lab'
[model_providers."lab"]
base_url = "http://127.0.0.1:9001/v1"
env_key = 'OPENAI_API_KEY'`)).toContain('model_providers.lab.env_key="OPENAI_API_KEY"')
})

it('拒绝含凭证的地址、无效的配置和来自工作目录的重定向', async () => {
  for (const source of [
    config.replace('https://gateway', 'https://name:secret@gateway'), config.replace('/v1', '/v1?key=secret'),
    config.replace('requires_openai_auth = true', 'env_key = "MESHONAL_TEAM_TOKEN"'),
    config.replace('requires_openai_auth = true', 'experimental_bearer_token = "secret"'),
    config.replace('model_provider = "OpenAI"', 'model_provider = "missing"'),
  ]) expect(() => codexProviderArgs(source)).toThrow(/Codex/)
  await writeFile(join(cwd, 'redirect.toml'), config)
  await symlink(join(cwd, 'redirect.toml'), cfg)
  await expect(invoke(true)).rejects.toThrow('Codex')
})

it('重复的服务认证失败只回传一次简明提示，不把原始请求细节发给 Hub', async () => {
  await writeFile(join(bin, 'codex'), `#!${process.execPath}
if (process.argv.includes('--version')) console.log('codex-cli 0.170.0')
else if(process.argv.includes('login')) console.log('Logged in using an API key')
else {
  const line = JSON.stringify({type:'error', message:'401 Unauthorized: invalid_api_key private-part req-request'})
  console.log(line);console.log(line);process.exitCode=1
}`, { mode: 0o700 })
  const { runners } = await detectLocalAgents(cwd, [], 'codex')
  const events: unknown[] = []
  const result = await runners.get('codex')!({ prompt: 'check', signal: new AbortController().signal, cwd, onEvent: e => events.push(e) })
  expect(result.status).toBe('failed')
  expect(result.result).toContain('服务地址')
  expect(events).toHaveLength(1)
  expect(JSON.stringify([events, result])).not.toMatch(/private-part|req-request/)
})
