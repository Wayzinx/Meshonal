import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { initProject } from '@meshonal/core'
import { createServer, enqueueTeamJob, teamNodes, teamJobs } from '@meshonal/server'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { AGENT_SETUP } from '@meshonal/core/agent-setup'
import { detectLocalAgents, locateAgentBinary, type CustomAgentSpec } from './worker-agents.js'
import { WorkerModelCache } from './worker-model-cache.js'

let root: string, bin: string, cwd: string, home: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'meshonal-device-adapter-'))
  bin = join(root, 'bin'); cwd = join(root, 'project'); home = join(root, 'home')
  await Promise.all([mkdir(bin), mkdir(cwd), mkdir(home)])
  vi.stubEnv('HOME', home); vi.stubEnv('PATH', [bin, dirname(process.execPath)].join(delimiter))
  vi.stubEnv('DSH_BIN', ''); vi.stubEnv('MESHONAL_AGENTS_DIR', join(root, 'managed'))
  vi.stubEnv('MESHONAL_SECRETS_FILE', join(root, 'no-secrets')); vi.stubEnv('MESHONAL_WORKER_ANTIGRAVITY_CMD', '')
})
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })
const result = { type: 'result', result: 'answer', is_error: false }
const cases = [
  { id: 'trae', args: ['exec', '--json', '-m', 'chosen'], events: [{ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { type: 'agent_message', text: 'answer' } }, { type: 'turn.completed' }] },
  { id: 'codex', args: ['exec', '--json', '--model', 'chosen', '--ephemeral', 'workspace-write'], events: [{ type: 'item.completed', item: { type: 'agent_message', text: 'answer' } }, { type: 'turn.completed' }] },
  { id: 'cursor-agent', args: ['-p', '--output-format', 'stream-json', '--model', 'chosen'], events: [result] },
  { id: 'qwen-code', args: ['-p', 'system\n\ntask', '--output-format', 'stream-json', '--model', 'chosen'], argvPrompt: true, events: [result] },
  { id: 'kimi-cli', args: ['--print', '-p', 'system\n\ntask', '--model', 'chosen'], argvPrompt: true, events: [{ role: 'assistant', content: 'answer' }] },
  { id: 'dsh', args: ['--profile', 'headless', '--json', '--patch', '-'], events: [{ type: 'final', text: 'answer' }] },
  { id: 'gemini-cli', args: ['-p', 'system\n\ntask', '--model', 'chosen'], argvPrompt: true, events: [{ type: 'message', role: 'assistant', content: 'answer' }, { type: 'result', status: 'success' }] },
  { id: 'opencode', args: ['run', '--format', 'json', '--model', 'chosen', '--', 'system\n\ntask'], argvPrompt: true, events: [{ type: 'text', part: { text: 'answer' } }, { type: 'step_finish', part: { reason: 'stop' } }] },
]

async function executable(name: string, source: string) {
  const file = join(bin, name)
  await writeFile(file, `#!${process.execPath}\n${source}\n`, { mode: 0o700 })
  return file
}

it('只在账号设备发现 CCA，同一启动器探测状态和模型，并传递只读、思考强度、续接和输入流', async () => {
  const accounts = join(home, '.claude-accounts')
  await mkdir(accounts)
  for (const file of ['pro.env', 'max.token', 'offline.env', 'other name.env']) await writeFile(join(accounts, file), '')
  vi.stubEnv('MESHONAL_CLAUDE_ACCOUNTS', undefined)
  vi.stubEnv('CLAUDE_ACCOUNTS_DIR', accounts)
  vi.stubEnv('ANTHROPIC_API_KEY', 'default-account-only')
  const shell = await executable('shell', `
const [mode, command, launcher, name, ...args] = process.argv.slice(2)
if (mode !== '-ic' || command !== 'cca "$@"' || launcher !== 'cca' || process.env.ANTHROPIC_API_KEY) process.exit(2)
const send = x => console.log(JSON.stringify(x))
if (args[0] === 'auth') {
  console.log('startup')
  send({loggedIn:name!=='offline'})
} else if (args.includes('--input-format')) {
  const rl=require('node:readline').createInterface({input:process.stdin})
  rl.on('line', line => {
    const request=JSON.parse(line)
    if (request.request.subtype !== 'initialize') process.exit(2)
    send({type:'control_response',response:{request_id:request.request_id,subtype:'success',response:{models:[
      {value:'default'},{value:name+'-model'},{value:name+'-model'}]}}})
  })
} else {
  const prompt=require('node:fs').readFileSync(0,'utf8')
  send({type:'result',result:JSON.stringify({args,prompt,name}),session_id:name+'-session'})
}`)
  vi.stubEnv('SHELL', shell)
  const shared = await detectLocalAgents(cwd, [], 'claude-code.pro')
  expect(shared.capabilities).toEqual([])
  expect((await locateAgentBinary(cwd, 'claude-code.pro')).bin).toBeUndefined()
  const inventory = await detectLocalAgents(cwd, [], 'auto', { personal: true })
  const cca = inventory.capabilities.filter(a => a.harness.startsWith('claude-code.'))
  expect(cca.map(a => [a.displayName, a.state])).toEqual([['CCA Max', 'ready'], ['CCA offline', 'needs_login'], ['CCA Pro', 'ready']])
  expect(inventory.runners.has('claude-code.offline')).toBe(false)
  expect(inventory.catalogs.has('claude-code.offline')).toBe(false)
  for (const name of ['pro', 'max']) {
    const id = 'claude-code.' + name
    expect(await inventory.catalogs.get(id)!.read()).toEqual([name + '-model'])
    expect((await locateAgentBinary(cwd, id, [], [], true)).claudePrefix?.at(-1)).toBe(name)
    const run = await inventory.runners.get(id)!({ cwd, readOnly: true, model: name + '-model', effort: 'high',
      sessionId: name + '-previous', prompt: '按原会话继续', signal: AbortSignal.timeout(5000), onEvent() {} })
    expect(run).toMatchObject({ status: 'succeeded', sessionId: name + '-session' })
    expect(JSON.parse(run.result)).toMatchObject({ name, prompt: '按原会话继续', args: expect.arrayContaining([
      '--model', name + '-model', '--effort', 'high', '--resume', name + '-previous', '--tools', 'Read,Grep,Glob',
    ]) })
  }
  const blocked = await detectLocalAgents(cwd, [], 'claude-code.pro', { personal: true, excludedDirs: [await realpath(bin)] })
  expect(blocked.runners.size).toBe(0)
  vi.stubEnv('MESHONAL_CLAUDE_ACCOUNTS', 'off')
  expect((await detectLocalAgents(cwd, [], 'claude-code.pro', { personal: true })).capabilities).toEqual([])
})

it('同一启动器短暂超时沿用上次清单，换账号或明确空列表后清除', async () => {
  const cache = new WorkerModelCache()
  const stop = new AbortController().signal
  const refresh = (identity: string, models?: string[]) => cache.refresh(new Map([['codex', { identity, read: async () => {
    if (!models) throw new Error('timeout')
    return models
  } }]]), stop)
  const time = vi.spyOn(Date, 'now')
  try {
    const now = Date.now()
    await refresh('one', ['model-1'])
    time.mockReturnValue(now + 601_000)
    await refresh('one')
    expect(cache.models.get('codex')).toEqual(['model-1'])
    await refresh('two')
    expect(cache.models.has('codex')).toBe(false)
    await refresh('three', ['model-3'])
    time.mockReturnValue(now + 1_202_000)
    await refresh('three', [])
    expect(cache.models.has('codex')).toBe(false)
  } finally { time.mockRestore() }
})

it.each(cases)('$id：发现后以真实非交互参数启动同一设备程序，只回传解析后的回答', async c => {
  const name = AGENT_SETUP[c.id]!.bin
  vi.stubEnv('DEEPSEEK_API_KEY', ''); vi.stubEnv('MESHONAL_TEAM_TOKEN', 'never-in-agent'); vi.stubEnv('CODEX_HOME', join(home, '.codex'))
  const file = await executable(name, `const fs=require('node:fs'); const args=process.argv.slice(2);
if (args[0]==='--version') {console.log('fixture v1');process.exit(0)}
if (args[0]==='login') {console.log('Logged in using device');process.exit(0)}
const stdin=fs.readFileSync(0,'utf8'); const patch=args.includes('--patch')?JSON.parse(fs.readFileSync(args[args.indexOf('--patch')+1],'utf8')):undefined;
fs.writeFileSync('observed.json',JSON.stringify({args,stdin,home:process.env.HOME,token:process.env.MESHONAL_TEAM_TOKEN,patch}));
for (const frame of ${JSON.stringify(c.events)}) console.log(JSON.stringify(frame));`)
  const found = await locateAgentBinary(cwd, c.id)
  expect(found.bin).toBe(await realpath(file))
  const inventory = await detectLocalAgents(cwd, [], c.id)
  expect(inventory.capabilities).toEqual([expect.objectContaining({ harness: c.id, available: true, version: 'fixture v1' })])
  const run = await inventory.runners.get(c.id)!({ prompt: 'task', systemAppend: 'system', model: 'chosen', cwd, signal: AbortSignal.timeout(5000), onEvent() {} })
  expect(run).toMatchObject({ status: 'succeeded', result: 'answer', finalText: 'answer' })
  const seen = JSON.parse(await readFile(join(cwd, 'observed.json'), 'utf8'))
  expect(seen.args).toEqual(expect.arrayContaining(c.args)); expect(seen.stdin).toBe(c.argvPrompt ? '' : 'system\n\ntask')
  expect(seen.home).toBe(await realpath(home)); expect(seen.token).toBeUndefined()
  if (c.id === 'dsh') expect(seen.patch[0].config).toMatchObject({ model: 'chosen', provider: 'deepseek-account' })
})

it('显式命令丢失不能退回同名内置项或保留旧 runner；存在但不能握手的 ACP 也不可调度', async () => {
  await executable('agy', 'process.exit(1)')
  const bad: CustomAgentSpec = { id: 'antigravity', transport: 'cli', command: ['not-installed'] }
  const missing = await detectLocalAgents(cwd, [bad], bad.id)
  expect(missing.capabilities).toEqual([expect.objectContaining({ available: false, state: 'missing' })]); expect(missing.runners.size).toBe(0)
  const failed = await detectLocalAgents(cwd, [], 'antigravity')
  expect(failed.capabilities[0]).toMatchObject({ available: false, state: 'error', reason: expect.stringContaining('initialize') })
  expect(failed.runners.size).toBe(0)
})

it('Link 使用同一个可选 ACP 命令握手、列模型和按旧版模型协议选模，不发送探测 prompt', async () => {
  const record = join(root, 'methods')
  await executable('goose', `if (process.argv[2] !== 'acp') process.exit(1);
const fs=require('node:fs'), rl=require('node:readline').createInterface({input:process.stdin}); let model;
rl.on('line', line=>{const {id,method,params}=JSON.parse(line); fs.appendFileSync(${JSON.stringify(record)}, method+'\\n');
const send=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})); let result={};
if(method==='initialize') result={protocolVersion:1};
else if(method==='session/new') result={sessionId:'goose-1',models:{availableModels:[{modelId:'device-one'}]}};
else if(method==='session/set_model') model=params.modelId;
else if(method==='session/prompt'){send({method:'session/update',params:{sessionId:'goose-1',update:{sessionUpdate:'agent_message_chunk',content:{text:model}}}});result={stopReason:'end_turn'}}
send({id,result})});`)
  const found = await detectLocalAgents(cwd, [], 'goose')
  expect(found.capabilities[0]).toMatchObject({ harness: 'goose', transport: 'acp', available: true, state: 'auth_unknown' })
  expect(await readFile(record, 'utf8')).toBe('initialize\n')
  expect(await found.catalogs.get('goose')!.read(AbortSignal.timeout(5000))).toEqual(['device-one'])
  expect(await readFile(record, 'utf8')).not.toContain('session/prompt')
  const run = await found.runners.get('goose')!({ prompt: 'ping', model: 'device-one', cwd, signal: AbortSignal.timeout(5000), onEvent() {} })
  expect(run).toMatchObject({ status: 'succeeded', result: 'device-one' })
})

it('握手成功过的 ACP Agent 一段时间内不再启动；人点重新检测时照样启动', async () => {
  const starts = join(root, 'starts')
  await executable('hello-acp', `require('node:fs').appendFileSync(${JSON.stringify(starts)}, 'x')
require('node:readline').createInterface({ input: process.stdin }).on('line', line => console.log(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result: { protocolVersion: 1 } })))`)
  const custom: CustomAgentSpec = { id: 'hello', transport: 'acp', command: ['hello-acp'] }
  for (const fresh of [false, false, true]) {
    expect((await detectLocalAgents(cwd, [custom], custom.id, { fresh })).capabilities[0]).toMatchObject({ available: true })
  }
  expect(await readFile(starts, 'utf8')).toBe('xx')
})

it('停止时立刻结束还没答话的探测，不留下进程', async () => {
  const pidFile = join(root, 'pid')
  await executable('silent-acp', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`)
  const custom: CustomAgentSpec = { id: 'silent', transport: 'acp', command: ['silent-acp'] }
  const stop = new AbortController()
  const detecting = detectLocalAgents(cwd, [custom], custom.id, { signal: stop.signal })
  const pid = await vi.waitFor(async () => { const id = Number(await readFile(pidFile, 'utf8')); expect(id).toBeGreaterThan(0); return id }, { timeout: 5000 })
  const at = performance.now()
  stop.abort()
  expect((await detecting).runners.size).toBe(0)
  expect(performance.now() - at).toBeLessThan(2000)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
})

it('不把另一授权项目中的可执行文件注册为设备工具，即使设备 PATH 中有符号链接', async () => {
  const other = await realpath(await mkdtemp(join(root, 'other-')))
  const target = join(other, 'tool'); await writeFile(target, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  await symlink(target, join(bin, 'my-device-cli'))
  const custom: CustomAgentSpec = { id: 'mine', transport: 'cli', command: ['my-device-cli'] }
  const found = await detectLocalAgents(cwd, [custom], custom.id, { excludedDirs: [other] })
  expect(found.capabilities[0]).toMatchObject({ state: 'missing', available: false })
  expect(await locateAgentBinary(cwd, custom.id, [custom], [other])).not.toHaveProperty('bin')
})

it('截断的协议输出即使退出码为零也不算执行成功', async () => {
  await executable('cursor-agent', `if(process.argv.includes('--version')) console.log('v1'); else console.log(JSON.stringify({type:'system',subtype:'init',session_id:'s'}))`)
  const inv = await detectLocalAgents(cwd, [], 'cursor-agent')
  expect(await inv.runners.get('cursor-agent')!({ prompt: 'x', cwd, signal: AbortSignal.timeout(5000), onEvent() {} })).toMatchObject({ status: 'failed', result: expect.stringContaining('missing terminal') })
})

it('登录状态更新时，后台自动查询的旧目录不能覆盖手动结果', async () => {
  const cache = new WorkerModelCache(); let release!: (ids: string[]) => void
  const readers = new Map([['cli', { identity: 'one', read: () => new Promise<string[]>(resolve => { release = resolve }) }]])
  const loading = cache.refresh(readers, new AbortController().signal)
  cache.set('cli', ['after-login']); release(['stale']); await loading
  expect(cache.models.get('cli')).toEqual(['after-login'])
})

it('Link 首次登记不等模型列表；后续 poll 自动上报，Hub 派单后收到该设备的真实回包', async () => {
  const gate = join(root, 'release-catalog')
  await executable('cursor-agent', `const args=process.argv.slice(2), fs=require('node:fs');
if(args[0]==='--version') console.log('fixture v1');
else if(args[0]==='--list-models'){const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(timer);console.log('device-only - Fixture model')}},30)}
else {const input=fs.readFileSync(0,'utf8'); setTimeout(()=>console.log(JSON.stringify({type:'result',result:args[args.indexOf('--model')+1]+':'+input})),2500)}`)
  vi.stubEnv('CODEX_HOME', join(home, '.codex'))
  vi.stubEnv('MESHONAL_TEAM_NODES', undefined); vi.stubEnv('MESHONAL_LINK_DIR', join(home, '.meshonal-link'))
  const stores = await initProject(join(root, 'alpha'))
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'alpha' }, members: [{ id: 'owner', name: 'Owner', role: 'owner' }] }))
  const server = await createServer({ projectDir: stores.projectDir, port: 0 })
  try {
    const response = await fetch(server.url + '/api/space/devices/link', { method: 'POST', headers: { 'content-type': 'application/json', 'x-meshonal-user': 'owner' },
      body: JSON.stringify({ nodeId: 'link', harness: 'cursor-agent' }) })
    expect(response.status).toBe(200)
    const { code } = await response.json() as { code: string }
    const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url))
    const worker = spawn(process.execPath, [cli, 'link', '--hub', server.url, '--space', 'alpha', '--node', 'link', '--harness', 'cursor-agent', '--project', cwd], { cwd, stdio: ['pipe', 'ignore', 'ignore'] })
    const closed = once(worker, 'close'); worker.stdin.end(code)
    try {
      await vi.waitFor(async () => expect((await teamNodes(stores))[0]).toMatchObject({ harness: 'cursor-agent', online: true }), { timeout: 8000 })
      expect((await teamNodes(stores))[0]?.models).toBeUndefined()
      await writeFile(gate, '')
      await vi.waitFor(async () => expect((await teamNodes(stores))[0]?.models).toEqual(['device-only']), { timeout: 8000 })
      await enqueueTeamJob(stores, { id: 'fixture-task', nodeId: 'link', harness: 'cursor-agent', prompt: 'ping', model: 'device-only', actorId: 'owner' })
      await vi.waitFor(async () => expect((await teamJobs(stores))[0]).toMatchObject({ status: 'succeeded', result: 'device-only:ping' }), { timeout: 12000 })
    } finally { await writeFile(gate, ''); worker.kill('SIGTERM'); await closed }
  } finally { await server.close() }
}, 30_000)
