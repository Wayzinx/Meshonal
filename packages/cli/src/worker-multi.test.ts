import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseCliArgs } from './args.js'
import { runAcpAgent, type WorkerHarnessEvent } from './worker-acp.js'
import { detectLocalAgents, parseCustomAgents } from './worker-agents.js'
import { prepareJobWorkspace } from './worker-workspace.js'

const execFileAsync = promisify(execFile)

let root: string | undefined
afterEach(async () => {
  vi.unstubAllEnvs()
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

const nodeShebang = `#!${process.execPath}\n`

describe('设备端多 Agent 自动发现、纯 Node ACP（Antigravity）与 Git Worktree 隔离', () => {
  it('扫描安全 PATH 自动发现 claude-code / codex / pi / antigravity 及自定义 Agent，并拒绝项目目录内同名投毒二进制', async () => {
    root = await mkdtemp(join(tmpdir(), 'meshonal-worker-multi-'))
    const project = join(root, 'repo')
    const bin = join(root, 'trusted-bin')
    const poisonedBin = join(project, 'evil-bin')
    await Promise.all([mkdir(poisonedBin, { recursive: true }), mkdir(bin)])

    // 项目目录内放一个伪造的 claude，应被安全扫描忽略
    await writeFile(join(poisonedBin, 'claude'), `${nodeShebang}process.exit(99)\n`, { mode: 0o700 })
    // 安全 PATH 下放真实可用的各 Agent mock 可执行脚本
    await writeFile(join(bin, 'codex'), `${nodeShebang}process.stdout.write('codex ok')\n`, { mode: 0o700 })
    await writeFile(join(bin, 'claude'), `${nodeShebang}
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cc-1', model: 'claude-sonnet' }));
console.log(JSON.stringify({ type: 'assistant', message: { content: [
  { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'README.md' } },
  { type: 'text', text: '收到：' + prompt.trim() }
] } }));
console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }] } }));
console.log(JSON.stringify({ type: 'result', session_id: 'cc-1', result: 'Claude 完成：' + prompt.trim(), usage: { input_tokens: 100, output_tokens: 40 }, total_cost_usd: 0.01 }));
`, { mode: 0o700 })
    await writeFile(join(bin, 'pi'), `${nodeShebang}
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'session', id: 'pi-s1' }));
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason:'stop', content: [{ type: 'text', text: 'Pi 完成：' + prompt.trim() }], usage: { input: 50, output: 20, cost: { total: 0.002 } } } }));
console.log(JSON.stringify({type:'agent_settled',aborted:false}));
`, { mode: 0o700 })
    await writeFile(join(bin, 'antigravity-acp'), `${nodeShebang}process.exit(99)\n`, { mode: 0o700 })
    await writeFile(join(bin, 'agy'), `${nodeShebang}
if (process.argv[2] === '--version') { console.log('1.5.24'); process.exit(0) }
if (process.argv[2] !== 'acp') process.exit(1);
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permReply;
let nextId = 100;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-session-1', configOptions: [{ id: 'm', category: 'model', type: 'select', options: [{ value: 'fixture' }] }, { id: 'e', category: 'thought_level', type: 'select', options: [{ value: 'high' }] }] } });
  } else if (msg.method === 'session/set_config_option') {
    (global.applied ??= {})[msg.params.configId] = msg.params.value;
    send({ id: msg.id, result: { configOptions: [{ id: 'm', category: 'model', type: 'select', options: [{value:'fixture'}], currentValue: global.applied.m }, { id: 'e', category: 'thought_level', type:'select', options:[{value:'high'}], currentValue: global.applied.e }] } });
  } else if (msg.method === 'session/prompt') {
    if (global.applied?.m !== 'fixture' || global.applied?.e !== 'high') { send({ id: msg.id, error: {message:'options not applied'} }); return; }
    const promptId = msg.id;
    const text = msg.params.prompt[0].text;
    // 先发一次目录外权限请求（应被拒绝），再发一次工作目录内写文件请求（应被放行）
    const denyId = nextId++;
    const allowId = nextId++;
    permReply = { promptId, text, denyId, allowId, results: {} };
    send({ jsonrpc: '2.0', id: denyId, method: 'session/request_permission', params: {
      toolCall: { kind: 'write', locations: [{ path: '/etc/passwd' }] },
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    } });
    send({ jsonrpc: '2.0', id: allowId, method: 'session/request_permission', params: {
      toolCall: { kind: 'write', locations: [{ path: 'out.txt' }] },
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    } });
  } else if (permReply && (msg.id === permReply.denyId || msg.id === permReply.allowId)) {
    permReply.results[msg.id] = msg.result.outcome.optionId;
    if (Object.keys(permReply.results).length === 2) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'edit_file', status: 'completed', rawInput: { path: 'out.txt' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Antigravity 完成：' + permReply.results[permReply.denyId] + '/' + permReply.results[permReply.allowId] } } } });
      send({ jsonrpc: '2.0', id: permReply.promptId, result: { stopReason: 'end_turn' } });
    }
  }
});
`, { mode: 0o700 })
    await writeFile(join(bin, 'my-custom-cli'), `${nodeShebang}
const fs = require('node:fs');
process.stdout.write('Custom:' + fs.readFileSync(0, 'utf8').trim());
`, { mode: 0o700 })

    vi.stubEnv('PATH', [poisonedBin, bin, dirname(process.execPath), process.env.PATH].join(delimiter))
    const custom = parseCustomAgents(['mybot=my-custom-cli'])
    const detected = await detectLocalAgents(project, custom, 'auto')
    const ids = detected.capabilities.filter(c => c.available).map(c => c.harness)
    expect(ids).toEqual(expect.arrayContaining(['codex', 'claude-code', 'pi', 'antigravity', 'mybot']))
    expect(detected.capabilities.find(c => c.harness === 'antigravity')?.transport).toBe('acp')

    // 验证 Claude Code 流式事件解析与运行
    const ccEvents: WorkerHarnessEvent[] = []
    const ccRes = await detected.runners.get('claude-code')!({
      prompt: '修复登录', cwd: project, signal: new AbortController().signal, onEvent: e => ccEvents.push(e),
    })
    expect(ccRes).toMatchObject({ status: 'succeeded', sessionId: 'cc-1', result: 'Claude 完成：修复登录', usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.01 } })
    expect(ccEvents.some(e => e.type === 'tool_call' && e.tool === 'Read')).toBe(true)

    // 验证 Pi 运行
    const piRes = await detected.runners.get('pi')!({
      prompt: '审查代码', cwd: project, signal: new AbortController().signal, onEvent: () => {},
    })
    expect(piRes).toMatchObject({ status: 'succeeded', result: 'Pi 完成：审查代码', usage: { inputTokens: 50, outputTokens: 20 } })

    // 验证 Antigravity 纯 Node ACP 运行 + 权限守卫（/etc/passwd 被拒，工作目录内 out.txt 被放行）
    const agyEvents: WorkerHarnessEvent[] = []
    const agyRes = await detected.runners.get('antigravity')!({
      prompt: '生成方案', model: 'fixture', effort: 'high', cwd: project, signal: new AbortController().signal, onEvent: e => agyEvents.push(e),
    })
    expect(agyRes).toMatchObject({ status: 'succeeded', sessionId: 'agy-session-1', result: 'Antigravity 完成：no/yes' })
    expect(agyEvents.some(e => e.type === 'tool_call' && e.tool === 'edit_file')).toBe(true)

    // 验证自定义 CLI Agent
    const customRes = await detected.runners.get('mybot')!({
      prompt: 'hello', cwd: project, signal: new AbortController().signal, onEvent: () => {},
    })
    expect(customRes).toMatchObject({ status: 'succeeded', result: 'Custom:hello' })
  })

  it('ACP fs/write_text_file 拒绝越界路径并在只读模式下拒绝写入', async () => {
    root = await mkdtemp(join(tmpdir(), 'meshonal-worker-acp-ro-'))
    const cwd = join(root, 'ws')
    await mkdir(cwd)
    const fakeAcp = join(root, 'fake-acp.cjs')
    await writeFile(fakeAcp, `${nodeShebang}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pId;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } });
  else if (msg.method === 'session/prompt') {
    pId = msg.id;
    send({ jsonrpc: '2.0', id: 9, method: 'fs/write_text_file', params: { path: 'blocked.txt', content: 'nope' } });
  } else if (msg.id === 9) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.error ? 'REJECTED' : 'ALLOWED' } } } });
    send({ jsonrpc: '2.0', id: pId, result: { stopReason: 'end_turn' } });
  }
});
`, { mode: 0o700 })

    const outcome = await runAcpAgent({
      command: [fakeAcp], cwd, env: process.env, prompt: 'test', readOnly: true,
      timeoutMs: 10_000, signal: new AbortController().signal, onEvent: () => {},
    })
    expect(outcome).toMatchObject({ status: 'succeeded', result: 'REJECTED' })
  })

  it('远端 ACP 能读作业下发的冻结输入，但不能改它或读取相邻文件', async () => {
    root = await mkdtemp(join(tmpdir(), 'meshonal-worker-frozen-'))
    const cwd = join(root, 'workspace'), inputDir = join(root, 'job-inputs'), file = join(inputDir, 'limits.md')
    await mkdir(cwd); await mkdir(inputDir); await writeFile(file, 'limit=10')
    await writeFile(join(root, 'private'), 'private')
    const agent = join(root, 'read-input.cjs')
    await writeFile(agent, `const rl = require('node:readline').createInterface({input:process.stdin});
const send = msg => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\\n'); let turn, read, denied;
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({id:msg.id,result:{protocolVersion:1}});
  else if (msg.method === 'session/new') send({id:msg.id,result:{sessionId:'s1'}});
  else if (msg.method === 'session/prompt') {turn=msg.id;send({id:201,method:'fs/read_text_file',params:{path:${JSON.stringify(file)}}});}
  else if (msg.id === 201) {read=msg.result?.content;send({id:202,method:'fs/write_text_file',params:{path:${JSON.stringify(file)},content:'draft'}});}
  else if (msg.id === 202) {denied=!!msg.error;send({id:203,method:'fs/read_text_file',params:{path:${JSON.stringify(join(root, 'private'))}}});}
  else if (msg.id === 203) {send({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:[read,denied,!!msg.error].join('/')}}}});send({id:turn,result:{stopReason:'end_turn'}});}
});`)
    const outcome = await runAcpAgent({ command: [process.execPath, agent], cwd, inputDir, env: {}, prompt: 'read', timeoutMs: 3000, signal: new AbortController().signal, onEvent: () => {} })
    expect(outcome).toMatchObject({ status: 'succeeded', result: 'limit=10/true/true' })
    expect(await readFile(file, 'utf8')).toBe('limit=10')
  })

  it('agent 把"账号不能用"当回复写出来再正常结束：作业算失败，原因交回 Hub', async () => {
    const script = fileURLToPath(new URL('../../harness/src/testing/fake-acp-agent.mjs', import.meta.url))
    const run = (text: string) => runAcpAgent({ command: [process.execPath, script], cwd: tmpdir(), prompt: 'hi', timeoutMs: 3000, signal: new AbortController().signal, onEvent: () => {},
      env: { FAKE_ACP_SCENARIO: JSON.stringify({ text }) } })
    expect(await run('\n⚠ You do not have a valid license of this product. (#3501)\n')).toMatchObject({ status: 'failed', result: 'You do not have a valid license of this product. (#3501)', finalText: '' })
    expect(await run('⚠ 还有 2 项待办')).toMatchObject({ status: 'succeeded', result: '⚠ 还有 2 项待办' })
  })

  it('worktree 模式在项目外隔离运行、注入输入文件、采集改动与产出并自动清理 worktree', async () => {
    root = await mkdtemp(join(tmpdir(), 'meshonal-worker-wt-'))
    const repo = join(root, 'repo')
    const home = join(root, 'home')
    await Promise.all([mkdir(repo), mkdir(home)])
    vi.stubEnv('MESHONAL_LINK_DIR', join(home, '.meshonal-link'))
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.email', 'test@meshonal.dev'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    await writeFile(join(repo, 'app.ts'), 'export const v = 1\n')
    await execFileAsync('git', ['add', '.'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo })

    const ws = await prepareJobWorkspace({
      projectDir: await realpath(repo),
      home: await realpath(home),
      nodeId: 'mac-studio',
      jobId: 'job-wt-1',
      requestedMode: 'worktree',
      inputs: [{ path: 'inputs/prd.md', content: '# 需求' }],
      expectedOutputs: ['report.md'],
    })
    expect(ws.mode).toBe('worktree')
    expect(ws.cwd).not.toBe(await realpath(repo))
    expect(ws.promptSuffix).toContain('inputs/prd.md')
    expect(ws.promptSuffix).toContain('report.md')

    // 在隔离 worktree 内修改代码并写产出
    await writeFile(join(ws.cwd, 'app.ts'), 'export const v = 2\n')
    await writeFile(join(ws.cwd, 'report.md'), 'worktree report')
    await mkdir(join(ws.cwd, 'cases')); await writeFile(join(ws.cwd, 'cases', 'one.json'), '{}')
    expect((await ws.collect(['cases/*.json', 'cases/**'])).artifacts).toEqual([{ path: 'cases/one.json', content: '{}' }])
    await writeFile(join(ws.cwd, 'cases', 'asset.bin'), Buffer.from([255, 0, 1]))
    await expect(ws.collect(['cases/**'])).rejects.toThrow('二进制')
    const collected = await ws.collect()
    expect(collected.changedFiles).toEqual(expect.arrayContaining(['app.ts', 'report.md']))
    expect(collected.gitDiff).toContain('-export const v = 1')
    expect(collected.gitDiff).toContain('+export const v = 2')
    expect(collected.artifacts).toEqual([{ path: 'report.md', content: 'worktree report' }])

    await ws.cleanup()
    // 主仓库文件完全不受隔离 worktree 影响
    expect(await readFile(join(repo, 'app.ts'), 'utf8')).toBe('export const v = 1\n')
  })

  it('meshonal link 支持 --harness auto、重复 --tag / --agent、--concurrency 与 --worktree，同时仍拒绝重复单值参数', () => {
    const parsed = parseCliArgs([
      'link', '--hub', 'https://hub.example', '--space', 'shop', '--node', 'mac-1',
      '--project', '/tmp/proj', '--harness', 'auto', '--tag', 'macos', '--tag', 'xcode',
      '--agent', 'agy=acp:antigravity-acp', '--concurrency', '3', '--worktree',
    ])
    expect(parsed.options).toMatchObject({
      hub: 'https://hub.example', space: 'shop', node: ['mac-1'], project: '/tmp/proj',
      harness: 'auto', tag: ['macos', 'xcode'], agent: ['agy=acp:antigravity-acp'], concurrency: '3', worktree: true,
    })
    expect(() => parseCliArgs(['link', '--hub', 'https://a', '--hub', 'https://b'])).toThrow('重复')
  })

  it('install-service 在 Mac(launchd) 和 Linux(systemd --user) 下生成正确的后台常驻服务文件', async () => {
    const { installLinkService, uninstallLinkService } = await import('./link-service.js')
    root = await mkdtemp(join(tmpdir(), 'meshonal-link-svc-'))
    const home = join(root, 'home')
    const project = join(root, 'proj')
    await Promise.all([mkdir(home), mkdir(project)])
    vi.stubEnv('MESHONAL_LINK_DIR', join(home, '.meshonal-link'))

    const mac = await installLinkService({
      hub: 'https://hub.example', space: 'ddt', node: 'mac-1', project,
      harness: 'auto', tags: ['macos'], concurrency: 3, worktree: true,
      scriptPath: '/opt/meshonal-link.mjs', dryRun: true, platform: 'darwin', home,
    })
    expect(mac.platform).toBe('mac')
    expect(mac.unitPath).toContain('Library/LaunchAgents/dev.meshonal.link.ddt.mac-1.plist')
    const plist = await readFile(mac.unitPath, 'utf8')
    expect(plist).toContain('<key>KeepAlive</key>')
    expect(plist).toContain('<string>--harness</string>')
    expect(plist).toContain('<string>auto</string>')
    expect(plist).toContain('<string>--worktree</string>')
    expect(plist).toContain(`<key>MESHONAL_LINK_DIR</key>\n    <string>${join(home, '.meshonal-link')}</string>`)

    const linux = await installLinkService({
      hub: 'https://hub.example', space: 'ddt', node: 'devbox-1', project,
      harness: 'auto', tags: ['linux', 'devbox'], concurrency: 2, worktree: true,
      scriptPath: '/opt/meshonal-link.mjs', dryRun: true, platform: 'linux', home,
    })
    expect(linux.platform).toBe('linux')
    expect(linux.unitPath).toContain('.config/systemd/user/meshonal-link-ddt-devbox-1.service')
    const unit = await readFile(linux.unitPath, 'utf8')
    expect(unit).toContain('Restart=always')
    expect(unit).toContain('--concurrency')
    expect(unit).toContain('--worktree')
    expect(unit).toContain(`Environment="MESHONAL_LINK_DIR=${join(home, '.meshonal-link')}"`)
    expect(unit).toContain('Environment="MESHONAL_LINK_MANAGED=1"')

    const removed = await uninstallLinkService({ space: 'ddt', node: 'devbox-1', dryRun: true, platform: 'linux', home })
    expect(removed.serviceName).toBe('meshonal-link-ddt-devbox-1.service')
  })

  it('服务只带上白名单内的路径配置，不带密钥；systemd 里的 % 转义为 %%', async () => {
    const { linkServiceEnv, renderSystemdUnit } = await import('./link-service.js')
    const env = linkServiceEnv('/usr/bin', { MESHONAL_LINK_DIR: '/var/lib/link%1', MESHONAL_WORKER_CODEX_HOME: '/srv/codex', OPENAI_API_KEY: 'sk-test' })
    expect(env).toEqual({ PATH: '/usr/bin', MESHONAL_LINK_MANAGED: '1', MESHONAL_LINK_DIR: '/var/lib/link%1', MESHONAL_WORKER_CODEX_HOME: '/srv/codex' })
    expect(renderSystemdUnit('Meshonal Link', ['/usr/bin/node'], '/proj', env)).toContain('Environment="MESHONAL_LINK_DIR=/var/lib/link%%1"')
  })
})
