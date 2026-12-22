import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listAcpModels } from './worker-acp.js'
import {
  deviceAgentKeyStatuses,
  deviceAgentSecretEnv,
  executeDeviceSetupDirective,
  listDeviceAgentModels,
  probeAgentAuth,
  readDeviceSecrets,
  writeDeviceSecret,
  type DeviceSetupProgress,
} from './worker-setup.js'

const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function tempDir(prefix = 'meshonal-worker-setup-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const nodeShebang = `#!${process.execPath}\n`

describe('设备端 Agent 挂起安装、密钥库、设备码登录与模型发现（docs/design/42 §6）', () => {
  it.each([
    ['Signed in', 0, 'ready'], ['Not signed in', 1, 'needs_login'],
    ['unknown flag: --status', 1, 'auth_unknown'], ['Signed in', 1, 'auth_unknown'],
  ] as const)('agy login --status 区分明确登录、未登录与不支持命令 %s / %i', async (line, code, state) => {
    const root = await tempDir()
    const file = join(root, 'agy')
    await writeFile(file, nodeShebang + `if (process.argv.slice(2).join(' ') !== 'login --status') process.exit(9)
      console.error(${JSON.stringify(line)}); process.exitCode = ${code}`, { mode: 0o700 })
    expect((await probeAgentAuth('antigravity', file, {}, root)).state).toBe(state)
  })

  it('Codex debug models 缺失时使用 app-server 分页列出可见模型，不发推理请求', async () => {
    const root = await tempDir()
    const file = join(root, 'codex')
    await writeFile(file, nodeShebang + `
if (process.argv[2] !== 'app-server') process.exit(2)
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  if(method==='initialized') return
  if(method!=='initialize' && method!=='model/list') process.exit(3)
  const result=method==='initialize'?{}:params.cursor==='page-2'
    ? {data:[{id:'next'},{model:'selected'}]}
    : {data:[{id:'preset',model:'selected'},{id:'internal',hidden:true}],nextCursor:'page-2'}
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
})`, { mode: 0o700 })
    expect((await listDeviceAgentModels('codex', file, root, {})).models).toEqual(['selected', 'next'])
  })

  it.each([
    ['API key configured - masked-value\nAuthentication is verified when making a request.', 0, 'ready'],
    ['API key configured - masked-value', 1, 'auth_unknown'],
    ['API key not configured', 1, 'needs_login'],
    ['Not logged in', 0, 'needs_login'],
  ] as const)('兼容 Codex 密钥状态，输出 %s、退出码 %i', async (line, code, state) => {
    const root = await tempDir()
    const file = join(root, 'codex')
    await writeFile(file, nodeShebang + `console.error(${JSON.stringify(line)}); process.exitCode = ${code}`, { mode: 0o700 })
    const status = await probeAgentAuth('codex', file, {}, root)
    expect(status.state).toBe(state)
    expect(JSON.stringify(status)).not.toContain('masked-value')
  })

  it('密钥库以 0600 原子写入、按 agent 严格隔离并拒绝符号链接', async () => {
    const root = await tempDir()
    const secretFile = join(root, 'vault', 'secrets.json')
    vi.stubEnv('MESHONAL_SECRETS_FILE', secretFile)

    await writeDeviceSecret('MESHONAL_DSH_DEEPSEEK_API_KEY', 'sk-synthetic-ds-001')
    expect((await stat(secretFile)).mode & 0o777).toBe(0o600)
    expect(readDeviceSecrets()).toEqual({ MESHONAL_DSH_DEEPSEEK_API_KEY: 'sk-synthetic-ds-001' })
    expect(deviceAgentSecretEnv('dsh')).toEqual({ DEEPSEEK_API_KEY: 'sk-synthetic-ds-001' })
    expect(deviceAgentSecretEnv('claude-code')).toEqual({})
    expect(deviceAgentKeyStatuses('dsh')).toEqual([expect.objectContaining({ env: 'DEEPSEEK_API_KEY', present: true })])

    await writeDeviceSecret('MESHONAL_DSH_DEEPSEEK_API_KEY', null)
    expect(deviceAgentSecretEnv('dsh')).toEqual({})

    const linkTarget = join(root, 'outside.json')
    await writeFile(linkTarget, '{}')
    const linkPath = join(root, 'link.json')
    await symlink(linkTarget, linkPath)
    vi.stubEnv('MESHONAL_SECRETS_FILE', linkPath)
    await expect(writeDeviceSecret('MESHONAL_DSH_DEEPSEEK_API_KEY', 'x')).rejects.toThrow('符号链接')
  })

  it('ACP 启动失败与成功的空模型清单不混淆', async () => {
    const dir = await tempDir()
    await expect(listAcpModels([join(dir, 'missing')], dir, {}, 1000)).rejects.toThrow('ENOENT')
    const fixture = join(dir, 'empty')
    await writeFile(fixture, `${nodeShebang}require('node:readline').createInterface({input:process.stdin}).on('line', line => {
const {id, method} = JSON.parse(line); console.log(JSON.stringify({jsonrpc:'2.0', id, result: method === 'initialize' ? {protocolVersion:1} : {sessionId:'empty'}})); });`, { mode: 0o700 })
    await expect(listAcpModels([fixture], dir, {})).resolves.toEqual([])
  })

  it.each(['codex', 'trae'])('%s 通过 debug models 列出可见模型，超过 256 KiB 也不截断', async harness => {
    const root = await tempDir(), bin = join(root, 'cli')
    await writeFile(bin, `${nodeShebang}if (process.argv.slice(2).join(' ') !== 'debug models') process.exit(2)
const rows = [{slug:'visible', visibility:'list', description:'x'.repeat(300000)}, {slug:'hidden', visibility:'hide'}];
console.log(JSON.stringify(${harness === 'codex' ? '{models:rows}' : 'rows'}));`, { mode: 0o700 })
    expect((await listDeviceAgentModels(harness, bin, root, {})).models).toEqual(['visible'])
  })

  it('执行 install / set-key / login / list-models 挂起指令并脱敏回报进度', async () => {
    const root = await tempDir()
    const project = join(root, 'repo')
    const fakeBin = join(root, 'bin')
    const agentsDir = join(root, 'agents')
    const secretFile = join(root, 'vault', 'secrets.json')
    await Promise.all([mkdir(project), mkdir(fakeBin)])
    vi.stubEnv('MESHONAL_AGENTS_DIR', agentsDir)
    vi.stubEnv('MESHONAL_SECRETS_FILE', secretFile)

    // 假的 npm：按 --prefix 安装一个报版本的 gemini
    await writeFile(join(fakeBin, 'npm'), [
      '#!/bin/sh',
      'prefix=""',
      'while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done',
      'mkdir -p "$prefix/bin"',
      'printf \'#!/bin/sh\\necho "gemini-0.99.0"\\n\' > "$prefix/bin/gemini"',
      'chmod +x "$prefix/bin/gemini"',
      'echo "installed gemini"',
    ].join('\n'), { mode: 0o755 })

    // 假的 claude：调用 $BROWSER 并输出设备码，模拟 OAuth 截获
    await writeFile(join(fakeBin, 'claude'), [
      '#!/bin/sh',
      'if [ "$1" = "auth" ] && [ "$2" = "login" ]; then',
      '  "$BROWSER" "https://claude.ai/oauth/authorize?state=abc"',
      '  echo "Enter one-time code: ABCD-EFGH"',
      '  exit 0',
      'fi',
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
      '  echo \'{"loggedIn":true}\'',
      '  exit 0',
      'fi',
      'echo "claude-2.1.0"',
    ].join('\n'), { mode: 0o755 })

    // 假的 ACP agent：用于验证 listAcpModels
    await writeFile(join(fakeBin, 'antigravity-acp'), `${nodeShebang}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: true } } } });
  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-1', configOptions: [{ id: 'm', category: 'model', type: 'select', options: [{ value: 'gemini-3-pro' }, { group: 'Anthropic', options: [{ value: 'claude-4.5' }] }] }] } });
  else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`, { mode: 0o755 })

    vi.stubEnv('PATH', [fakeBin, process.env.PATH].join(delimiter))
    const cachedModels = new Map<string, string[]>()
    // 探测在 worker-device-adapters.test 覆盖，此处只验证指令确实请求刷新。
    const refreshAgents = vi.fn(async () => [])

    const dirs = [fakeBin, '/usr/bin', '/bin']

    // 1. set-key 写入设备本地 0600 密钥库，且不把明文写进日志
    const keyReports: DeviceSetupProgress[] = []
    await executeDeviceSetupDirective({
      directive: { id: 't-key', kind: 'set-key', agent: 'dsh', env: 'DEEPSEEK_API_KEY', value: 'sk-secret-value-999' },
      cwd: project, home: root, trustedDirs: dirs,
      locateAgentBin: async () => ({}),
      onModelsDiscovered: (h, m) => cachedModels.set(h, m),
      onRefreshAgents: refreshAgents,
      onReport: async (p) => { keyReports.push(p) },
      signal: new AbortController().signal,
    })
    expect(keyReports.at(-1)?.status).toBe('succeeded')
    expect(JSON.stringify(keyReports)).not.toContain('sk-secret-value-999')
    expect(JSON.parse(await readFile(secretFile, 'utf8'))).toEqual({ MESHONAL_DSH_DEEPSEEK_API_KEY: 'sk-secret-value-999' })

    // 2. install 按内置 npm 配方安装并验证版本
    const installReports: DeviceSetupProgress[] = []
    await executeDeviceSetupDirective({
      directive: { id: 't-inst', kind: 'install', agent: 'gemini-cli' },
      cwd: project, home: root, trustedDirs: dirs,
      locateAgentBin: async () => ({}),
      onModelsDiscovered: (h, m) => cachedModels.set(h, m),
      onRefreshAgents: refreshAgents,
      onReport: async (p) => { installReports.push(p) },
      signal: new AbortController().signal,
    })
    expect(installReports.at(-1)).toMatchObject({ status: 'succeeded', version: 'gemini-0.99.0' })

    // 3. login 截获 BROWSER 链接与设备码并上报 waiting_auth → succeeded
    const loginReports: DeviceSetupProgress[] = []
    await executeDeviceSetupDirective({
      directive: { id: 't-login', kind: 'login', agent: 'claude-code' },
      cwd: project, home: root, trustedDirs: dirs,
      locateAgentBin: async () => ({ bin: join(fakeBin, 'claude') }),
      onModelsDiscovered: (h, m) => cachedModels.set(h, m),
      onRefreshAgents: refreshAgents,
      onReport: async (p) => { loginReports.push(p) },
      signal: new AbortController().signal,
    })
    expect(loginReports.at(-1)).toMatchObject({
      status: 'succeeded',
      authUrl: 'https://claude.ai/oauth/authorize?state=abc',
      deviceCode: 'ABCD-EFGH',
    })

    // 4. list-models 经 ACP 探测远端模型并缓存
    const acpModels = await listAcpModels([join(fakeBin, 'antigravity-acp')], project, process.env)
    expect(acpModels).toEqual(['gemini-3-pro', 'claude-4.5'])
    const modelReports: DeviceSetupProgress[] = []
    await executeDeviceSetupDirective({
      directive: { id: 't-models', kind: 'list-models', agent: 'antigravity' },
      cwd: project, home: root, trustedDirs: dirs,
      locateAgentBin: async () => ({ bin: join(fakeBin, 'antigravity-acp'), acpCommand: [join(fakeBin, 'antigravity-acp')] }),
      onModelsDiscovered: (h, m) => cachedModels.set(h, m),
      onRefreshAgents: refreshAgents,
      onReport: async (p) => { modelReports.push(p) },
      signal: new AbortController().signal,
    })
    expect(modelReports.at(-1)).toMatchObject({ status: 'succeeded', models: ['gemini-3-pro', 'claude-4.5'] })
    expect(cachedModels.get('antigravity')).toEqual(['gemini-3-pro', 'claude-4.5'])
    expect(refreshAgents).toHaveBeenCalledTimes(4)
  })
})
