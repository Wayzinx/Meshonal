import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessEvent, HarnessRequest } from '@meshonal/core'
import { createClaudeCodeHarness, createClaudeCodeParser } from './claude-code.js'
import { runProcess } from './process.js'
import type { ProcessResult } from './process.js'

vi.mock('./process.js', async importOriginal => ({
  ...await importOriginal<typeof import('./process.js')>(), runProcess: vi.fn(),
}))

// 按 Claude stream-json 格式构造的合成样例，非真实模型任务录制。
const fixture = `{"type":"system","subtype":"init","session_id":"claude-s","model":"opus"}
{"type":"assistant","message":{"content":[{"type":"text","text":"读取文件"},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a.ts"}},{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"false"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","is_error":true,"content":"exit 1"},{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"file body"}]}]}}
{"type":"result","is_error":false,"result":"完成","session_id":"claude-final","usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":30},"total_cost_usd":0.12}`

// 2026-11-04本机手工探测录制，标识/文本脱敏且省略无关字段。
const recordedFixture = `{"type":"system","subtype":"init","session_id":"recorded-id"}
{"type":"assistant","session_id":"recorded-id","message":{"role":"assistant","type":"message","content":[{"type":"text","text":"[recorded text omitted]"}]},"error":"[recorded text omitted]"}
{"type":"result","subtype":"success","session_id":"recorded-id","result":"[recorded text omitted]","is_error":true,"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0},"total_cost_usd":0}`
const req: HarnessRequest = { prompt: 'task $HOME `literal`', cwd: tmpdir() }
const success: ProcessResult = { ok: true, stdout: '', stderr: '', exitCode: 0 }

function mockOutput(output: string, proc: Partial<ProcessResult> = {}) {
  vi.mocked(runProcess).mockImplementation(async (_bin, _args, _req, options) => {
    output.split('\n').forEach(line => options?.onLine?.(line))
    return { ...success, stdout: output, ...proc }
  })
}

// 不能返回 mock 本身：vitest 会把 beforeEach 的返回值当清理函数无参调用一次
beforeEach(() => { vi.mocked(runProcess).mockReset() })

describe('Claude stream parser', () => {
  it('回放本机录制：result.subtype=success 不能覆盖 is_error=true', async () => {
    const parser = createClaudeCodeParser()
    recordedFixture.split('\n').forEach(parser.onLine)
    expect(parser.result()).toMatchObject({ ok: false, finalText: '[recorded text omitted]', sessionId: 'recorded-id',
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 } })
    expect(parser.result().error).toBe('Claude Code：[recorded text omitted]')
    mockOutput(recordedFixture, { ok: false, exitCode: 1, error: '[recorded text omitted]', stderr: '[recorded text omitted]' })
    expect(await createClaudeCodeHarness().run(req, () => {})).toMatchObject({ ok: false, exitCode: 1 })
  })

  it.each([
    ['', ''],
    ['{"type":"system","subtype":"init","session_id":"s"}', ''],
    ['{"type":"assistant","message":{"content":[{"type":"text","text":"partial"}]}}', 'partial'],
  ])('进程 exit0 但缺少 result 时失败，并保留已有文本: %s', async (output, finalText) => {
    mockOutput(output)
    const result = await createClaudeCodeHarness().run(req, () => {})
    expect(result).toMatchObject({ ok: false, finalText, exitCode: 0 })
    expect(result.error).toMatch(/Incomplete.*missing terminal result/)
  })

  it('损坏协议 JSON 记录错误和 message，后续 result 不能洗白', () => {
    const events: HarnessEvent[] = []
    const parser = createClaudeCodeParser(event => events.push(event))
    parser.onLine('{"type":"error","message":"permission denied"')
    fixture.split('\n').forEach(parser.onLine)
    expect(parser.result()).toMatchObject({ ok: false, finalText: '完成' })
    expect(parser.result().error).toContain('Malformed protocol JSON')
    expect(parser.result().error).toContain('permission denied')
    expect(events).toContainEqual(expect.objectContaining({ type: 'message', role: 'system', text: expect.stringContaining('permission denied') }))
  })

  it('thinking_tokens 这类进度计数行不记成消息', () => {
    const events: HarnessEvent[] = []
    const parser = createClaudeCodeParser(event => events.push(event))
    for (let i = 1; i <= 50; i++) parser.onLine(JSON.stringify({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: i, estimated_tokens_delta: 1, session_id: 's' }))
    parser.onLine(JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: 1 }))
    expect(events.filter(e => e.type === 'message')).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'message', role: 'system', text: expect.stringContaining('api_retry') })
  })

  it('读取未完成快照不会导致后续正常 result 永久失败', () => {
    const parser = createClaudeCodeParser()
    expect(parser.result().ok).toBe(false)
    fixture.split('\n').forEach(parser.onLine)
    expect(parser.result().ok).toBe(true)
  })

  it('提取 session/result/usage/cost，并按 ID 关联乱序工具输出', () => {
    const events: HarnessEvent[] = []
    const parser = createClaudeCodeParser(event => events.push(event))
    fixture.split('\n').forEach(parser.onLine)
    expect(parser.result()).toEqual({ ok: true, finalText: '完成', sessionId: 'claude-final',
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 30, costUsd: 0.12 } })
    expect(events).toContainEqual({ type: 'started', sessionId: 'claude-s', model: 'opus' })
    expect(events).toContainEqual({ type: 'message', role: 'assistant', text: '读取文件' })
    expect(events).toContainEqual({ type: 'tool_call', phase: 'end', callId: expect.any(String), durationMs: expect.any(Number), tool: 'Bash', input: '{"command":"false"}', output: 'exit 1', ok: false })
    expect(events).toContainEqual({ type: 'tool_call', phase: 'end', callId: expect.any(String), durationMs: expect.any(Number), tool: 'Read', input: '{"file_path":"a.ts"}', output: '[{"type":"text","text":"file body"}]', ok: true })
    expect(events).toContainEqual({ type: 'usage', usage: parser.result().usage })
  })

  it('result.is_error 只留人能读的原因，不把整段 JSON 塞进错误', () => {
    const parser = createClaudeCodeParser()
    parser.onLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', api_error_status: null,
      result: "Your account is on hold and can't use Claude Code.", usage: { input_tokens: 0, output_tokens: 0 }, permission_denials: [] }))
    expect(parser.result().error).toBe("Claude Code：Your account is on hold and can't use Claude Code.")
    parser.onLine('{"type":"result","is_error":true}')
    expect(parser.result().error).toContain('"is_error":true')
  })

  it('result.is_error 保留嵌套错误，后续成功 result 不洗白', () => {
    const parser = createClaudeCodeParser()
    parser.onLine('{"type":"result","is_error":true,"errors":[{"code":429,"message":"rate limit"}]}')
    parser.onLine('{"type":"result","is_error":false,"result":"partial"}')
    expect(parser.result()).toMatchObject({ ok: false, finalText: 'partial' })
    expect(parser.result().error).toContain('429')
    expect(parser.result().error).toContain('rate limit')
  })

  it('无 result 时保留最后助手文本，不混入 user/未知/坏 JSON', () => {
    const events: HarnessEvent[] = []
    const parser = createClaudeCodeParser(event => events.push(event))
    for (const line of [
      '{"type":"assistant","message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}',
      '{"type":"user","message":{"content":[{"type":"text","text":"user"},{"type":"tool_result","tool_use_id":"missing","content":"orphan"}]}}',
      '{bad json', '{"type":"future","text":"not final"}', 'null', '[]', '',
    ]) parser.onLine(line)
    expect(parser.result().finalText).toBe('ab')
    expect(events).toContainEqual({ type: 'message', role: 'system', text: '{bad json' })
    expect(events.some(event => event.type === 'message' && event.text.includes('orphan'))).toBe(true)
    expect(events.filter(event => event.type === 'tool_call')).toHaveLength(0)
  })

  it('不把不完整 usage 补零伪装成完整用量', () => {
    const parser = createClaudeCodeParser()
    parser.onLine('{"type":"result","usage":{"input_tokens":1},"total_cost_usd":0.2}')
    expect(parser.result().usage).toBeUndefined()
  })

  it('事件回调异常交给 process 层处理，不当坏 JSON 吞掉', () => {
    const parser = createClaudeCodeParser(() => { throw new Error('sink failed') })
    expect(() => parser.onLine('{"type":"system","subtype":"init"}')).toThrow('sink failed')
  })
})

describe('Claude adapter', () => {
  it('使用原生 system 参数并把 prompt 原样送到 stdin', async () => {
    mockOutput(fixture)
    const request = { ...req, model: 'opus', effort: 'high' as const, sessionId: 'old', systemAppend: 'system', env: { TEST: '1' }, timeoutMs: 1000 }
    const events: HarnessEvent[] = []
    const result = await createClaudeCodeHarness({ bin: '/custom/claude' }).run(request, event => events.push(event))
    expect(runProcess).toHaveBeenCalledWith('/custom/claude', ['-p', '--output-format', 'stream-json', '--verbose',
      '--model', 'opus', '--effort', 'high', '--resume', 'old', '--append-system-prompt', 'system', '--permission-mode', 'bypassPermissions', '--setting-sources', 'project,local',
      '--settings', expect.stringMatching(/meshonal-claude-.*settings\.json$/)],
    { ...request, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', TEST: '1', MESHONAL_GUARD_ROOTS: JSON.stringify([req.cwd]) } }, { stdin: req.prompt, onLine: expect.any(Function) })
    expect(result.ok).toBe(true)
    expect(events.some(event => event.type === 'usage')).toBe(true)
  })

  it('不加载个人 ~/.claude 设置；MESHONAL_CLAUDE_SETTING_SOURCES 可放开', async () => {
    mockOutput('{"type":"result","result":"done"}')
    await createClaudeCodeHarness().run({ ...req, env: { MESHONAL_CLAUDE_SETTING_SOURCES: 'user,project,local' } }, () => {})
    const args = vi.mocked(runProcess).mock.calls[0]![1]
    expect(args.slice(args.indexOf('--setting-sources'), args.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'user,project,local'])
  })

  it('流水线里默认关自动记忆，env 显式给了就按给的', async () => {
    mockOutput('{"type":"result","result":"done"}')
    await createClaudeCodeHarness().run({ ...req, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' } }, () => {})
    expect(vi.mocked(runProcess).mock.calls[0]![2].env).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0', MESHONAL_GUARD_ROOTS: JSON.stringify([req.cwd]) })
  })

  it('新会话不附加 resume/model/system 参数', async () => {
    mockOutput(fixture)
    await createClaudeCodeHarness().run(req, () => {})
    expect(vi.mocked(runProcess).mock.calls[0]?.slice(0, 2)).toEqual(['claude',
      ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--setting-sources', 'project,local', '--settings', expect.any(String)]])
  })

  it('本机档注入命令守卫：PreToolUse 拦 Bash，放行范围是工作目录和读写挂载，跑完删掉临时设置', async () => {
    let settings: { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string; timeout: number }> }> } } | undefined
    let file = ''
    vi.mocked(runProcess).mockImplementation(async (_bin, args, _req, options) => {
      file = args[args.indexOf('--settings') + 1]!
      settings = JSON.parse(readFileSync(file, 'utf8'))
      options?.onLine?.('{"type":"result","result":"done"}')
      return success
    })
    const sandbox = { id: 's', provider: 'local', spec: { workdir: req.cwd, mounts: [
      { source: req.cwd, target: req.cwd, mode: 'rw' as const }, { source: '/work/ws', target: '/work/ws', mode: 'rw' as const }, { source: '/work/skills', target: '/work/skills', mode: 'ro' as const }] } }
    await createClaudeCodeHarness().run({ ...req, sandbox: sandbox as unknown as HarnessRequest['sandbox'] }, () => {})
    const hook = settings!.hooks.PreToolUse[0]!
    expect(hook.matcher).toBe('Bash')
    expect(hook.hooks[0]).toMatchObject({ type: 'command', timeout: 10, command: expect.stringMatching(/'--no-warnings' '.*command-guard\.(?:js|ts)'$/) })
    expect(vi.mocked(runProcess).mock.calls[0]![2].env!.MESHONAL_GUARD_ROOTS).toBe(JSON.stringify([req.cwd, '/work/ws']))
    expect(existsSync(file)).toBe(false)
  })

  it.each([
    ['MESHONAL_COMMAND_GUARD=off', { env: { MESHONAL_COMMAND_GUARD: 'off' } }],
    ['只读调用', { readOnly: true }],
    ['docker 沙箱', { sandbox: { id: 's', provider: 'docker', spec: { workdir: '/w', mounts: [] } } as unknown as HarnessRequest['sandbox'] }],
  ])('%s 时不注入命令守卫', async (_label, patch) => {
    mockOutput('{"type":"result","result":"done"}')
    await createClaudeCodeHarness().run({ ...req, ...patch }, () => {})
    expect(vi.mocked(runProcess).mock.calls[0]![1]).not.toContain('--settings')
  })

  it('合并进程失败、解析错误、exitCode/transcript', async () => {
    mockOutput('{"type":"result","is_error":true,"result":"401 sign in"}', {
      ok: false, exitCode: 2, error: 'timeout\n503 overloaded', stderr: '503 overloaded', transcriptPath: '/tmp/transcript',
    })
    const result = await createClaudeCodeHarness().run(req, () => {})
    expect(result).toMatchObject({ ok: false, exitCode: 2, transcriptPath: '/tmp/transcript' })
    expect(result.error).toContain('401')
    expect(result.error).toContain('timeout')
    expect(result.error).toContain('503 overloaded')
  })

  it.each([
    ['```json\n{"a":1}\n```\n```json\n{"a":2}\n```', { a: 2 }],
    ['```json\n{"a":1}\n```\n```json\nbroken\n```', undefined],
    ['plain answer', undefined],
  ])('schema 存在才提取最后块，不做校验: %s', async (answer, structured) => {
    mockOutput(JSON.stringify({ type: 'result', result: answer, is_error: false }))
    const adapter = createClaudeCodeHarness()
    expect(await adapter.run({ ...req, resultSchema: {} }, () => {})).toMatchObject({ ok: true, structured })
    expect(await adapter.run(req, () => {})).not.toHaveProperty('structured')
  })

  it.each([true, false])('available 只调用 --version: %s', async ok => {
    vi.mocked(runProcess).mockResolvedValue({ ...success, ok, error: ok ? undefined : 'ENOENT' })
    expect(await createClaudeCodeHarness().available()).toEqual(ok ? { ok: true } : { ok: false, reason: 'ENOENT' })
    expect(runProcess).toHaveBeenCalledWith('claude', ['--version'], expect.objectContaining({ timeoutMs: 5000 }))
  })
})

describe('cca 账号变体', () => {
  const launcher = ['/bin/zsh', '-ic', 'cca "$@"', 'cca', 'max']
  const account = () => createClaudeCodeHarness({ id: 'claude-code.max', displayName: 'Claude Code · max', launcher })

  it('经 cca 启动：启动前缀在前，meshonal 的参数原样跟在后面；提示词仍走 stdin', async () => {
    mockOutput(fixture)
    const result = await account().run({ ...req, model: 'opus' }, () => {})
    expect(result.ok).toBe(true)
    const [bin, args, , options] = vi.mocked(runProcess).mock.calls[0]!
    expect(bin).toBe('/bin/zsh')
    expect(args.slice(0, 4)).toEqual(['-ic', 'cca "$@"', 'cca', 'max'])
    expect(args.slice(4, 6)).toEqual(['-p', '--output-format'])
    expect(args).toContain('--model')
    expect(options?.stdin).toBe(req.prompt)
  })

  it('不能改接别家 API（cca 会盖掉 ANTHROPIC_BASE_URL），能力里也不声明', async () => {
    const harness = account()
    expect(harness.capabilities).toMatchObject({ customProvider: false })
    expect(harness.capabilities?.providerProtocols).toBeUndefined()
    const result = await harness.run({ ...req, provider: { id: 'ds', protocol: 'anthropic-messages', baseURL: 'https://example.invalid' } }, () => {})
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('不能改接其他模型 API') })
    expect(runProcess).not.toHaveBeenCalled()
  })

  it('cca 不存在（shell 退出码 127）说清楚原因；可用性检查也经 cca', async () => {
    vi.mocked(runProcess).mockResolvedValue({ ok: false, stdout: '', stderr: 'zsh: command not found: cca', exitCode: 127 })
    expect(await account().available()).toMatchObject({ ok: false, reason: expect.stringContaining('没找到 cca') })
    expect(vi.mocked(runProcess).mock.calls[0]![1]).toEqual(['-ic', 'cca "$@"', 'cca', 'max', '--version'])
  })
})
