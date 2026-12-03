import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { toStrictSchema, dropNullOptionals } from '@meshonal/core'
import type { CatalogModel, HarnessCapabilities } from '@meshonal/core'
import type { HarnessAdapter, HarnessEvent, HarnessResult } from '@meshonal/core'
import { addUsage, describeCodexSessions, readCodexSessions } from './codex-subagents.js'
import { ParseState, object, string, text, readUsage, promptWithInstructions, readProviderApiKey } from './parse.js'
import type { EventSink, StreamParser } from './parse.js'
import { finalizeResult, runProcess } from './process.js'
import { listCliModels, parseCodexModels, parseTraeModels } from './model-list.js'

export interface CodexOptions { bin?: string; env?: Record<string, string> }

export function createCodexParser(onEvent: EventSink = () => {}): StreamParser {
  const state = new ParseState(onEvent)
  let completed = false
  return state.parser(data => {
    if (data.type === 'thread.started') state.started(data.thread_id)
    else if (data.type === 'item.started') {
      const item = object(data.item)
      if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(String(item.type))) {
        const tool = item.type === 'mcp_tool_call' ? [string(item.server), string(item.tool)].filter(Boolean).join('.') || 'mcp_tool_call' : String(item.type)
        state.tool(item.id, tool, item.command ?? item.changes ?? item.arguments ?? item.query)
      }
    } else if (data.type === 'item.completed') {
      const item = object(data.item)
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        state.value.finalText = item.text
        state.message(item.text, 'assistant')
      } else if (item.type === 'reasoning') state.message(item.text ?? item)
      // 启动阶段的 item.error 可以是可恢复通知；整轮失败由顶层错误和终止事件判断。
      else if (item.type === 'error') state.message(item)
      else if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(String(item.type))) {
        const tool = item.type === 'mcp_tool_call' ? [string(item.server), string(item.tool)].filter(Boolean).join('.') || 'mcp_tool_call' : String(item.type)
        const output = item.aggregated_output ?? item.error ?? item.result ?? item
        const ok = item.status !== 'failed' && !item.error && (item.type !== 'command_execution' || item.exit_code === 0)
        if (state.hasTool(item.id)) state.toolResult(item.id, output, ok, data)
        else onEvent({ type: 'tool_call', tool, input: text(item.command ?? item.changes ?? item.arguments ?? item.query), output: text(output), ok })
      } else state.message(data)
    } else if (data.type === 'turn.completed') {
      completed = true
      const usage = readUsage(data.usage)
      if (usage) {
        state.value.usage = usage
        onEvent({ type: 'usage', usage })
      }
    } else if (data.type === 'error' || data.type === 'turn.failed') state.fail(data)
    else state.message(data)
  }, () => !completed && state.value.ok
    ? { ...state.value, ok: false, error: 'Incomplete Codex stream: missing terminal turn.completed event' }
    : { ...state.value })
}

/**
 * 事件流只报主会话：把本轮分出的原生子 agent 补进轨迹和用量，并留一句上下文占用的说明。
 * 用量事件按"每次一条、求和"消费，所以这里只补子 agent 的增量，结果里的用量是主会话加子 agent 的总和。
 */
async function accountSubagents(parsed: HarnessResult, home: string | undefined, since: number, onEvent: (event: HarnessEvent) => void): Promise<void> {
  try {
    const { main, subagents } = await readCodexSessions(parsed.sessionId!, { home, since })
    for (const agent of subagents) {
      onEvent({ type: 'tool_call', tool: 'spawn_agent', input: agent.path, ok: true, output: JSON.stringify({
        requests: agent.requests, inputTokens: agent.usage.inputTokens, cachedTokens: agent.usage.cachedTokens ?? 0,
        outputTokens: agent.usage.outputTokens, peakContextTokens: agent.peakContextTokens, depth: agent.depth }) })
    }
    const extra = addUsage(undefined, subagents.map((agent) => agent.usage))
    if (extra) {
      parsed.usage = addUsage(parsed.usage, [extra])
      onEvent({ type: 'usage', usage: extra })
    }
    const summary = describeCodexSessions(main, subagents)
    if (summary) onEvent({ type: 'message', role: 'system', text: summary })
  } catch { /* 计量读的是 CLI 的本地记录，读不了就按没有子 agent 处理，不影响节点结果。 */ }
}

// TOML 的 basic string 与 JSON 转义兼容，但 DEL 也必须显式转义。
function tomlString(value: string): string {
  return JSON.stringify(value).replace(/\u007f/g, '\\u007f')
}

export function createCodexHarness(options: CodexOptions = {}): HarnessAdapter {
  return createCodexFamilyHarness('codex', 'Codex', 'codex', options)
}

export function createTraeHarness(options: CodexOptions = {}): HarnessAdapter {
  return createCodexFamilyHarness('trae', 'TRAE CLI', 'traecli', options)
}

function createCodexFamilyHarness(id: string, displayName: string, command: string, options: CodexOptions): HarnessAdapter {
  const bin = options.bin ?? command
  const capabilities: HarnessCapabilities = {
    toolPhases: true, readOnly: false, modelOverride: true, effortOverride: true,
    resume: true, structuredOutput: true, toolEvents: true, usage: true, cost: false,
    compactionEvents: false, customProvider: true, sandbox: false, mcp: true,
    providerProtocols: ['openai-responses'],
  }
  return {
    id, displayName,
    capabilities,
    async listModels() {
      if (id === 'codex') return parseCodexModels(await listCliModels(bin, ['debug', 'models'], options.env))
      // TRAE CLI 的 debug models 带每个模型的推理档（选择器靠它显示思考强度）；没有这个子命令的旧版本退回只有 ID 的 models。
      // 没登录时 debug models 照样成功、只是给空数组，models 则什么都不输出：两边都空就明说要登录，别把空列表当结果缓存下来
      let models: CatalogModel[] = []
      try { models = parseCodexModels(await listCliModels(bin, ['debug', 'models'], options.env)) } catch { /* 旧版本没有 debug models */ }
      if (models.length) return models
      const output = await listCliModels(bin, ['models'], options.env)
      if (!output.trim()) throw new Error(`${displayName} 没有返回任何模型：这台机器上的 ${displayName} 多半还没登录，登录后再刷新`)
      return parseTraeModels(output)
    },
    async available() {
      const proc = await runProcess(bin, ['--version'], { prompt: '', cwd: process.cwd(), env: options.env, timeoutMs: 5_000 })
      return proc.ok ? { ok: true } : { ok: false, reason: proc.error || proc.stderr || 'Codex 不可用' }
    },
    async run(req, onEvent) {
      if (options.env && Object.keys(options.env).length) req = { ...req, env: { ...options.env, ...req.env } }
      const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', req.readOnly ? 'read-only' : 'danger-full-access', '-C', req.cwd]
      if (req.provider) {
        const provider = req.provider
        if (provider.protocol !== 'openai-responses') {
          return finalizeResult(req, { ok: false, finalText: '', error: `${displayName} provider 需要 openai-responses 协议` }, { ok: true, stdout: '', stderr: '' })
        }
        // Codex override 按点拆分路径，不按 TOML quoted key 解析。
        if (!/^[A-Za-z0-9_-]+$/.test(provider.id)) {
          return finalizeResult(req, { ok: false, finalText: '', error: `${displayName} provider id 只能包含字母、数字、下划线或短横线` }, { ok: true, stdout: '', stderr: '' })
        }
        const key = readProviderApiKey(req)
        if (key.name && !key.value) {
          return finalizeResult(req, { ok: false, finalText: '', error: `${displayName} 缺少密钥 ${key.name}` }, { ok: true, stdout: '', stderr: '' })
        }
        const prefix = `model_providers.${provider.id}`
        args.push('-c', `model_provider=${tomlString(provider.id)}`, '-c', `${prefix}.name=${tomlString(provider.id)}`)
        if (provider.baseURL !== undefined) args.push('-c', `${prefix}.base_url=${tomlString(provider.baseURL)}`)
        if (key.name !== undefined) args.push('-c', `${prefix}.env_key=${tomlString(key.name)}`)
        args.push('-c', `${prefix}.wire_api=${tomlString('responses')}`)
      }
      for (const [index, server] of (req.mcpServers ?? []).entries()) {
        if (!/^[A-Za-z0-9_-]+$/.test(server.name)) throw new Error('MCP 服务名不合法，请使用字母、数字、下划线或短横线')
        const prefix = `mcp_servers.${server.name}`, envName = `MESHONAL_MCP_TOKEN_${index}`
        // exec 的审批策略是 never：MCP 工具默认要审批，会被一律拒掉；这些工具由调用方自己把关（管家的写操作走提案）
        args.push('-c', `${prefix}.url=${tomlString(server.url)}`, '-c', `${prefix}.default_tools_approval_mode=${tomlString('approve')}`)
        const bearer = server.headers?.Authorization
        if (bearer) {
          if (!bearer.startsWith('Bearer ')) throw new Error('MCP 认证需要 Bearer 令牌，请重新发送消息')
          req = { ...req, env: { ...req.env, [envName]: bearer.slice(7) } }
          args.push('-c', `${prefix}.bearer_token_env_var=${tomlString(envName)}`)
        }
      }
      if (req.mcpServers?.length) args.push('-c', 'features.shell_tool=false')
      // 不读也不写使用者自己的跨会话记忆：每轮会注入几千 token 的个人记忆摘要，模型还会去读整份 MEMORY.md
      // （超过 CLI 单次读取上限就每轮报错一次）；meshonal 的经验和知识库另有来源，运行记录也不该混进个人记忆
      args.push('-c', 'features.memories=false')
      if (req.modelConfig?.contextWindow !== undefined) args.push('-c', `model_context_window=${req.modelConfig.contextWindow}`)
      if (req.model) args.push('-m', req.model)
      if (req.effort) args.push('-c', `model_reasoning_effort="${req.effort}"`)
      let strictSchema: Record<string, unknown> | undefined
      if (req.resultSchema) {
        try { strictSchema = toStrictSchema(req.resultSchema) }
        catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          onEvent({ type: 'message', role: 'system', text: `原生结构约束已降级为提示词与校验：${reason}` })
          req = { ...req, prompt: `${req.prompt}\n最后输出一个闭合的 json 代码块，满足：${JSON.stringify(req.resultSchema)}` }
        }
      }
      let schemaDir: string | undefined
      try {
        if (strictSchema) {
          schemaDir = await mkdtemp(join(tmpdir(), 'meshonal-output-schema-'))
          const file = join(schemaDir, 'schema.json')
          await writeFile(file, JSON.stringify(strictSchema), { mode: 0o600 })
          args.push('--output-schema', file)
        }
        // resume 子命令不接收 -C/--sandbox，公共选项必须放在它之前。
        if (req.sessionId) args.push('resume', req.sessionId)
        args.push('-')
        const parser = createCodexParser(onEvent)
        const startedAt = Date.now()
        const proc = await runProcess(bin, args, req, { stdin: promptWithInstructions(req), onLine: parser.onLine })
        const parsed = parser.result()
        if (id === 'codex' && parsed.sessionId) await accountSubagents(parsed, req.env?.CODEX_HOME, startedAt, onEvent)
        if (strictSchema && req.resultSchema) {
          try { parsed.structured = dropNullOptionals(JSON.parse(parsed.finalText), req.resultSchema) }
          catch { /* 格式错误留给统一校验与修正追问。 */ }
        }
        return finalizeResult(req, parsed, proc)
      } finally {
        if (schemaDir) await rm(schemaDir, { recursive: true, force: true })
      }
    },
  }
}
