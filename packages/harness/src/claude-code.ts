import { existsSync } from 'node:fs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { listClaudeModels } from './model-list.js'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { HarnessCapabilities, HarnessRequest } from '@meshonal/core'
import type { HarnessAdapter } from '@meshonal/core'
import { ParseState, object, string, number, readUsage, readProviderApiKey } from './parse.js'
import type { EventSink, JsonObject, StreamParser } from './parse.js'
import { claudeProviderEnv } from './claude-env.js'
import { finalizeResult, runProcess } from './process.js'

export interface ClaudeCodeOptions {
  bin?: string
  env?: Record<string, string>
  /** 多账号变体（cca 账号）用自己的 id 和名字 */
  id?: string
  displayName?: string
  /** 启动前缀：给了就用它代替 bin，例如经用户的 cca 启动某个账号 */
  launcher?: string[]
}

/** is_error 的 result 只留人能读的部分（HTTP 状态、result 文本、errors）；一样都取不到才整段保留。 */
function resultError(data: JsonObject): unknown {
  const errors = Array.isArray(data.errors)
    ? data.errors.map(entry => typeof entry === 'string' ? entry : [object(entry).code, string(object(entry).message)].filter(x => x !== undefined).join(' ')).filter(Boolean)
    : []
  const status = number(data.api_error_status)
  const parts = [status === undefined ? undefined : `HTTP ${status}`, string(data.result)?.trim(), ...errors].filter(Boolean)
  return parts.length ? `Claude Code：${parts.join('；')}` : data
}

/**
 * 只是进度计数的 system 行：新版 Claude Code 每多想一个 token 就发一条 thinking_tokens，
 * 一个评审节点能刷出几十万条，原样记成消息会把事件日志撑到上百 MB、运行页每次刷新都重绘。
 */
const NOISE_SYSTEM = new Set(['thinking_tokens'])

// 发布物直接运行 JS；源码模式须显式加载 tsx，Node 20 本身不识别 .ts。
const GUARD_SCRIPT = ['js', 'ts'].map((ext) => fileURLToPath(new URL(`./guard/command-guard.${ext}`, import.meta.url))).find((file) => existsSync(file))
const shellQuote = (part: string) => `'${part.replaceAll("'", `'\\''`)}'`

/**
 * 本机档（没有沙箱或 local 沙箱）且会用 Bash 时注入命令守卫（36 §3.3）：bypassPermissions 下没有别的关口。
 * 放行范围是工作目录和读写挂载；MESHONAL_COMMAND_GUARD=off 可以关。
 */
function commandGuard(req: HarnessRequest): { settings: string; roots: string[] } | undefined {
  if ((req.env?.MESHONAL_COMMAND_GUARD ?? process.env.MESHONAL_COMMAND_GUARD) === 'off' || !GUARD_SCRIPT) return undefined
  if (req.readOnly || req.mcpServers?.length || (req.sandbox && req.sandbox.provider !== 'local')) return undefined
  const roots = [req.cwd, ...(req.sandbox?.spec.mounts ?? []).filter((mount) => mount.mode === 'rw').map((mount) => mount.target)]
  const command = [process.execPath, '--no-warnings', ...(GUARD_SCRIPT.endsWith('.ts') ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : []), GUARD_SCRIPT].map(shellQuote).join(' ')
  return { roots: [...new Set(roots)], settings: JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 10 }] }] } }) }
}

export function createClaudeCodeParser(onEvent: EventSink = () => {}): StreamParser {
  const state = new ParseState(onEvent)
  let completed = false
  return state.parser(data => {
    if (data.type === 'system' && data.subtype === 'init') {
      state.started(data.session_id, data.model, data.effort, data.skills)
    } else if (data.type === 'system' && NOISE_SYSTEM.has(string(data.subtype) ?? '')) {
      return
    } else if (data.type === 'assistant' || data.type === 'user') {
      const message = object(data.message)
      const blocks = Array.isArray(message.content) ? message.content : []
      let assistantText = ''
      for (const entry of blocks) {
        const block = object(entry)
        if (block.type === 'text' && typeof block.text === 'string') {
          state.message(block.text, data.type)
          if (data.type === 'assistant') assistantText += block.text
        } else if (block.type === 'tool_use') {
          state.tool(block.id, string(block.name) ?? 'tool_use', block.input)
        } else if (block.type === 'tool_result') {
          state.toolResult(block.tool_use_id, block.content, block.is_error !== true, block)
        } else state.message(block)
      }
      if (assistantText) state.value.finalText = assistantText
    } else if (data.type === 'result') {
      completed = true
      state.value.sessionId = string(data.session_id) ?? state.value.sessionId
      state.value.finalText = string(data.result) ?? state.value.finalText
      if (data.structured_output !== undefined && data.structured_output !== null) state.value.structured = data.structured_output
      const usage = readUsage(data.usage)
      if (usage) {
        const costUsd = number(data.total_cost_usd)
        state.value.usage = { ...usage, ...(costUsd === undefined ? {} : { costUsd }) }
        onEvent({ type: 'usage', usage: state.value.usage })
      }
      if (data.is_error === true) state.fail(resultError(data))
    } else if (data.type === 'error') state.fail(data)
    else state.message(data)
  }, () => !completed && state.value.ok
    ? { ...state.value, ok: false, error: 'Incomplete Claude Code stream: missing terminal result event' }
    : { ...state.value })
}

function withoutCost(onEvent: EventSink): EventSink {
  return event => {
    if (event.type !== 'usage' || event.usage.costUsd === undefined) return onEvent(event)
    const { costUsd: _cost, ...usage } = event.usage
    onEvent({ ...event, usage })
  }
}

export function createClaudeCodeHarness(options: ClaudeCodeOptions = {}): HarnessAdapter {
  const command = options.launcher?.length ? options.launcher : [options.bin ?? 'claude']
  const [bin, ...prefix] = command as [string, ...string[]]
  // 账号变体走账号自己的订阅或网关：cca 会导出自己的 ANTHROPIC_BASE_URL，再改接别家 API 会被它盖掉
  const account = Boolean(options.launcher?.length)
  const capabilities: HarnessCapabilities = {
    toolPhases: true, readOnly: false, modelOverride: true, effortOverride: true,
    resume: true, structuredOutput: true, toolEvents: true, usage: true, cost: true,
    compactionEvents: false, customProvider: !account, sandbox: false, mcp: true,
    ...(account ? {} : { providerProtocols: ['anthropic-messages'] }),
  }
  const displayName = options.displayName ?? 'Claude Code'
  return {
    id: options.id ?? 'claude-code',
    displayName,
    capabilities,
    listModels: () => listClaudeModels(command, options.env),
    async available() {
      // 经 cca 时它会先做出口校验，比直接 --version 慢
      const proc = await runProcess(bin, [...prefix, '--version'], { prompt: '', cwd: process.cwd(), env: options.env, timeoutMs: account ? 20_000 : 5_000 })
      if (proc.ok) return { ok: true }
      if (account && proc.exitCode === 127) return { ok: false, reason: '没找到 cca：账号变体经你登录 shell 里的 cca 启动，请确认 cca 在交互 shell 里可用' }
      return { ok: false, reason: proc.error || proc.stderr || `${displayName} 不可用` }
    },
    async run(req, onEvent) {
      if (options.env && Object.keys(options.env).length) req = { ...req, env: { ...options.env, ...req.env } }
      let processReq = req
      if (req.provider && account) {
        return finalizeResult(req, { ok: false, finalText: '', error: `${displayName} 用账号自己的订阅或网关，不能改接其他模型 API；要接 API 请选 Claude Code` }, { ok: true, stdout: '', stderr: '' })
      }
      if (req.provider) {
        if (req.provider.protocol !== 'anthropic-messages') {
          return finalizeResult(req, { ok: false, finalText: '', error: 'Claude Code provider requires anthropic-messages protocol' }, { ok: true, stdout: '', stderr: '' })
        }
        const key = readProviderApiKey(req)
        if (key.name && !key.value) {
          return finalizeResult(req, { ok: false, finalText: '', error: `Claude Code provider missing API key environment variable: ${key.name}` }, { ok: true, stdout: '', stderr: '' })
        }
        processReq = { ...req, env: { ...req.env, ...claudeProviderEnv(req, key.value) } }
      }
      const args = ['-p', '--output-format', 'stream-json', '--verbose']
      if (req.resultSchema) args.push('--json-schema', JSON.stringify(req.resultSchema))
      // 只读调用（快照评审、修正追问）仍要能读冻结材料：只留读类工具；接 MCP 时下面整体换成 MCP 工具
      if (req.readOnly && !req.mcpServers?.length) args.push('--tools', 'Read,Grep,Glob')
      if (req.model) args.push('--model', req.model)
      if (req.effort) args.push('--effort', req.effort)
      if (req.sessionId) args.push('--resume', req.sessionId)
      if (req.systemAppend) args.push('--append-system-prompt', req.systemAppend)
      if (req.images?.length) {
        for (const dir of new Set(req.images.map(image => dirname(image.path)))) {
          args.push('--add-dir', dir)
        }
      }
      args.push('--permission-mode', 'bypassPermissions')
      // 流水线里的 agent 不加载个人 ~/.claude 设置（钩子、插件、env、个人 skills）：结果可复现，也不会被个人钩子拖到超时
      args.push('--setting-sources', processReq.env?.MESHONAL_CLAUDE_SETTING_SOURCES ?? process.env.MESHONAL_CLAUDE_SETTING_SOURCES ?? 'project,local')
      // 接别家 API 时 Claude Code 仍按 Anthropic 价目算 total_cost_usd，不能当真；成本由引擎按模型价格算
      const sink = req.provider ? withoutCost(onEvent) : onEvent
      const parser = createClaudeCodeParser(sink)
      // 自动记忆会往个人 ~/.claude/projects 写东西，流水线里关掉（env 里显式给了就按给的）
      // 接入 MCP 时显式放宽 MCP_TOOL_TIMEOUT（默认 60s 容易与后端工具等待撞车）
      processReq = {
        ...processReq,
        env: {
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          ...(req.mcpServers?.length ? { MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT ?? '180000' } : {}),
          ...processReq.env,
        },
      }
      let tempDir: string | undefined
      let proc: Awaited<ReturnType<typeof runProcess>>
      try {
        const guard = commandGuard(processReq)
        if (guard || req.mcpServers?.length) tempDir = await mkdtemp(join(tmpdir(), 'meshonal-claude-'))
        if (guard) {
          const file = join(tempDir!, 'settings.json')
          await writeFile(file, guard.settings, { mode: 0o600 })
          args.push('--settings', file)
          processReq = { ...processReq, env: { ...processReq.env, MESHONAL_GUARD_ROOTS: JSON.stringify(guard.roots) } }
        }
        if (req.mcpServers?.length) {
          const file = join(tempDir!, 'mcp.json')
          await writeFile(file, JSON.stringify({ mcpServers: Object.fromEntries(req.mcpServers.map(server => [server.name, { type: 'http', url: server.url, headers: server.headers }])) }), { mode: 0o600 })
          args.push('--mcp-config', file, '--strict-mcp-config', '--allowedTools', 'mcp__meshonal__*', '--tools', '')
        }
        proc = await runProcess(bin, [...prefix, ...args], processReq, { stdin: req.prompt, onLine: parser.onLine })
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true })
      }
      const result = finalizeResult(req, parser.result(), proc)
      if (req.provider && result.usage) delete result.usage.costUsd
      // 别家模型名 Claude Code 不认识，会往 stderr 打一行诊断；不是错误原因
      if (result.error) result.error = result.error.split('\n').filter(line => !line.startsWith('[claude-code:unrecognized_model]')).join('\n') || undefined
      return result
    },
  }
}
