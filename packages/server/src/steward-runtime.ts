import { AsyncResource } from 'node:async_hooks'
import { harnessAvailability } from './harness-availability.js'
import { dispatchQueue, explainDecision, findHarness, harnessEnvFailure, harnessSelectors, loadRoleSources, profilesFromSources, providerProtocols, rankCandidates, recordConversation, resolvePairing, resolveHarnessSelector, resolveSecret, StewardError, stewardName, surveyOptions,
  type BridgeRoute, type HarnessAdapter, type HarnessEvent, type HarnessRequest, type HarnessSelector, type MeshonalConfig, type ProjectStores, type ProviderBridge, type StewardDeps, type StewardPrefs, type StewardRuntimeChoice, type ToolSpec } from '@meshonal/core'
import { createHarnesses, createProvider, providerConfig, createRedactor, openMcpCli, type McpCli } from '@meshonal/harness'
import type { StewardMcp } from './steward-mcp.js'

type Run = NonNullable<Awaited<ReturnType<NonNullable<StewardDeps['resolveRuntime']>>>['run']>

export function stewardRuntime(deps: StewardDeps, userId: string, mcp: StewardMcp, url: () => string,
  harnesses = createHarnesses, bridge?: ProviderBridge): Pick<StewardDeps, 'runtimeChoices' | 'resolveRuntime'> {
  const prepare = async (prefs: StewardPrefs) => {
    const spaces = (await deps.spaces()).filter(space => !space.archived)
    let preferred = spaces.find(space => space.id === prefs.defaultSpace)
    let stores = preferred ? (await deps.open(preferred.id)).stores : undefined
    // 没设默认空间：取第一个配了模型的空间，别让排在最前的空空间把模型都藏掉
    if (!preferred) for (const space of spaces) {
      const opened = (await deps.open(space.id)).stores
      if (!stores) { preferred = space; stores = opened }
      if (Object.keys(opened.config.models ?? {}).length) { preferred = space; stores = opened; break }
    }
    const selection: HarnessSelector = (stores ? await defaultSelector(stores, prefs.harness) : prefs.harness) ?? { harness: 'native' }
    return { stores, config: stores?.config, selection, preferred }
  }
  const catalog = async (prefs: StewardPrefs) => {
    const { stores, config, selection, preferred } = await prepare(prefs)
    const adapters = harnesses({ config, projectDir: stores?.projectDir })
    const choices: StewardRuntimeChoice[] = []
    for (const [id, adapter] of Object.entries(adapters)) {
      // 管家的工具：能接 MCP 的走 MCP，接不了的改用命令行（meshonal-tools），所以外部 harness 都能选；mock 只给测试用
      if (id === 'mock') continue
      const availability: Awaited<ReturnType<HarnessAdapter['available']>> = id === 'native' ? { ok: true } : await harnessAvailability(config, stores?.projectDir, adapter)
      // 外部 harness 总能用自己的登录跑（自带模型）；能换 provider 的再列出空间里配的每个模型
      const own = [[undefined, undefined] as const]
      const models = id === 'native' ? Object.entries(config?.models ?? {}) : adapter.capabilities?.customProvider ? [...own, ...Object.entries(config?.models ?? {})] : own
      for (const [alias, model] of models) {
        const raw = model && config?.providers?.[model.provider]
        const configured = raw ? providerConfig(model!.provider, raw) : undefined
        // 内置直接调模型 API，只认 provider 提供的入口；外部 harness 协议对不上时经协议桥（和节点调用同一套判断）
        const resolved = resolvePairing(adapter.capabilities ?? {}, configured, bridge, config?.bridge?.privacy?.enabled)
        const provider = resolved.target
        let reason: string | undefined
        if (!availability.ok) reason = `${adapter.displayName} 未安装或不可用，请安装后重新选择`
        else if (!model && availability.ownReady === false) reason = availability.ownReason ?? '自带账号未就绪'
        else if (model && !configured) reason = '模型的 provider 未配置，请在空间设置中补全'
        else if (model?.kind === 'embedding') reason = '嵌入模型不能用于对话，请选择对话模型'
        else if (configured && !provider) reason = `协议不匹配：${providerProtocols(configured).join(' / ')}，请换一个模型或 harness`
        else if ('reason' in resolved && resolved.reason) reason = resolved.reason
        else if (provider?.apiKeyEnv && !resolveSecret(provider.apiKeyEnv)) reason = `缺少密钥环境变量 ${provider.apiKeyEnv}，请在模型设置中配置`
        else if (provider && !provider.baseURL) reason = '模型地址未配置，请在空间设置中补全'
        const pairing = id === 'native' && resolved.pairing?.mode !== 'bridge' ? undefined : resolved.pairing
        const choice: StewardRuntimeChoice = { harness: id, harnessLabel: id === 'native' ? '内置（直连模型 API）' : adapter.displayName,
          model: alias, modelLabel: model?.id ?? `${adapter.displayName} 自带模型`, provider: model?.provider,
          spaceId: preferred?.id, available: !reason, reason,
          isDefault: id === (selection.harness ?? 'native') && alias === selection.model && (!selection.provider || selection.provider === model?.provider), ...(pairing ? { pairing } : {}) }
        choices.push(choice)
      }
    }
    return choices
  }
  /** 按选中的执行器准备好这一轮：装没装、登没登录、模型配没配全，缺什么就报什么。 */
  const open = async (stores: ProjectStores, adapters: Record<string, HarnessAdapter>, config: MeshonalConfig, selected: HarnessSelector) => {
    let resolved: ReturnType<typeof resolveHarnessSelector>
    try { resolved = resolveHarnessSelector(selected, config, adapters, bridge) }
    catch (error) { throw new StewardError(400, (error as Error).message) }
    const { harness: adapter, model: modelId, modelConfig, provider, pairing } = resolved
    const availability = adapter.id === 'native' ? { ok: true } : await harnessAvailability(config, stores.projectDir, adapter)
    if (!availability.ok) throw new StewardError(400, `${adapter.displayName} 未安装或不可用，请安装后重新选择`)
    if (!provider && 'ownReady' in availability && availability.ownReady === false) throw new StewardError(400, availability.ownReason ?? '自带账号未就绪')
    if (modelConfig?.kind === 'embedding') throw new StewardError(400, '嵌入模型不能用于对话')
    if (provider?.apiKeyEnv && !resolveSecret(provider.apiKeyEnv)) throw new StewardError(400, `缺少密钥环境变量 ${provider.apiKeyEnv}`)
    if (provider && (!provider.baseURL || !modelId?.trim())) throw new StewardError(400, '模型地址或模型未配置')
    if (adapter.id === 'native') {
      if (!provider || !modelId) throw new StewardError(400, '直连 API 需要 provider 与模型')
      const chat: NonNullable<StewardDeps['chat']> = async (request, onToken) => {
        const route = pairing?.mode === 'bridge' ? await bridge!.open(provider, pairing.protocol!, { model: modelId, privacy: config.bridge?.privacy, signal: request.signal }) : undefined
        try {
          const result = await createProvider(provider.id, route?.provider ?? provider, { resolveSecret: name => route?.env[name] ?? resolveSecret(name) }).chat({ ...request, model: modelId })
          if (result.message.content) onToken?.(result.message.content)
          return result
        } finally { await route?.close() }
      }
      return { chat, model: selected.model, harness: adapter.id }
    }
    const run: Run = async turn => {
      const grant = mcp.issue({ userId: deps.actingUser?.() ?? userId, threadId: turn.threadId, specs: turn.specs, call: AsyncResource.bind(turn.call) })
      const server = { name: 'meshonal', url: url(), headers: { Authorization: `Bearer ${grant.token}` } }
      let route: BridgeRoute | undefined
      let cli: McpCli | undefined
      // 还在出事件（想、调工具、写字）就一直等；连续 STEWARD_IDLE_MS 没动静才算卡住
      const idle = new AbortController()
      let quiet: ReturnType<typeof setTimeout> | undefined
      const touch = () => { clearTimeout(quiet); quiet = setTimeout(() => idle.abort(), STEWARD_IDLE_MS) }
      touch()
      const startedAt = Date.now()
      const settle = (error?: string) => turn.signal?.aborted ? undefined : recordConversation(stores.meshonalDir, { selector: selected, role: 'steward', ms: Date.now() - startedAt, error })
      try {
        const history = turn.messages.filter(message => message.role !== 'system').slice(-40)
          .map(message => `${message.role}: ${message.content}`).join('\n\n').slice(-100000)
        let connection = provider
        // 协议对不上：每轮开一条本机协议桥路由，harness 连桥、拿一次性令牌，本轮结束就关
        if (pairing?.mode === 'bridge') {
          if (!bridge) throw new Error('协议桥没有启动')
          route = await bridge.open(connection!, pairing.protocol!, { model: modelId, ...(selected.effort ? { effort: selected.effort } : {}), ...(config.bridge?.privacy ? { privacy: config.bridge.privacy } : {}) })
          connection = route.provider
        }
        // 接不了 MCP 的 harness：同一套工具包成一条本轮有效的命令，用法写进系统提示
        if (!adapter.capabilities?.mcp) cli = await openMcpCli(server)
        const system = turn.messages.filter(message => message.role === 'system').map(message => message.content)
        const request: HarnessRequest = { prompt: history, systemAppend: [...system, ...(cli ? [cliGuide(cli.command, turn.specs)] : [])].join('\n\n'),
          cwd: stores.projectDir, model: modelId, modelConfig, effort: selected.effort, provider: connection, ...(route ? { env: route.env } : {}),
          readOnly: true, timeoutMs: STEWARD_TIMEOUT_MS, signal: turn.signal ? AbortSignal.any([turn.signal, idle.signal]) : idle.signal,
          ...(cli ? {} : { mcpServers: [server] }) }
        // 有人在等回话：不排队，但占一个名额，后面的节点让路
        const result = await dispatchQueue(stores.meshonalDir).interactive({ title: `${stewardName(deps)}对话`, role: 'steward' }, adapter.id,
          () => adapter.run(request, event => { touch(); if (!cli || !viaCli(event, cli.command)) turn.onEvent(event) }))
        const stalled = idle.signal.aborted && !turn.signal?.aborted
        await settle(result.ok ? undefined : stalled ? 'timed out' : result.error ?? '未完成回复')
        if (result.ok) return result.finalText
        // 回复已经写出来、进程却没按时退出（CLI 收尾卡住）：把写好的内容交给人，说明可能不完整，不整条判失败
        if ((stalled || isTimeout(result.error)) && result.finalText.trim()) return `${result.finalText}\n\n（${adapter.displayName} ${stalled ? `连续 ${STEWARD_IDLE_MS / 60_000} 分钟没有动静` : `在 ${STEWARD_TIMEOUT_MS / 60_000} 分钟内没有正常结束`}，以上是停止前写出的内容，可能不完整。）`
        if (stalled) throw new StewardError(502, `${adapter.displayName} 连续 ${STEWARD_IDLE_MS / 60_000} 分钟没有任何输出，像是卡住了，已停止。等一会儿点「重试」，或换一个模型`)
        throw new Error(result.error ?? '未完成回复')
      } catch (error) {
        if (error instanceof StewardError) throw error
        const reason = createRedactor([grant.token, ...Object.values(route?.env ?? {})])(error instanceof Error ? error.message : String(error))
        throw new StewardError(502, failureText(adapter.displayName, reason))
      } finally { clearTimeout(quiet); grant.revoke(); await route?.close().catch(() => undefined); await cli?.close().catch(() => undefined) }
    }
    return { run, model: modelId, harness: adapter.id }
  }
  return {
    runtimeChoices: catalog,
    resolveRuntime: async (prefs, runtime) => {
      const { stores, config: storedConfig, selection } = await prepare(prefs)
      if (!runtime && selection.harness === 'native' && !selection.model && !selection.provider) return {}
      if (!stores) throw new StewardError(400, '请先创建空间并配置运行时')
      const adapters = harnesses({ config: storedConfig, projectDir: stores.projectDir })
      const config = { ...stores.config, providers: Object.fromEntries(Object.entries(stores.config.providers ?? {}).map(([id, value]) => [id, providerConfig(id, value)])) }
      // 会话里点名了就只用那一个；用默认的按派活规则挑，接不了就看下一个
      if (runtime) return open(stores, adapters, config, { ...runtime, harness: runtime.harness ?? 'native' })
      const options = await surveyOptions(harnessSelectors(selection), { meshonalDir: stores.meshonalDir, role: 'steward',
        resolve: selector => resolveHarnessSelector(selector, config, adapters, bridge) })
      const ranked = rankCandidates(options.map(option => option.facts), dispatchQueue(stores.meshonalDir).load, config.scheduling?.strategy ?? 'auto')
      let failure: unknown
      const openFrom = async (rank: number) => {
        for (const candidate of ranked.slice(rank)) {
          try { return { candidate, opened: await open(stores, adapters, config, options[candidate.position]!.selector) } }
          catch (error) {
            failure ??= error
            candidate.excluded ??= error instanceof Error ? error.message : String(error)
          }
        }
        return undefined
      }
      const first = await openFrom(0)
      if (!first) throw failure
      if (!first.opened.run) return first.opened
      const answer = async (turn: Parameters<Run>[0], { candidate, opened }: typeof first): Promise<string> => {
        let started = false
        try {
          const text = await opened.run!({ ...turn,
            call: (name, input) => { started = true; return turn.call(name, input) },
            onEvent: event => { started ||= event.type === 'tool_call' || (event.type === 'message' && event.role === 'assistant'); turn.onEvent(event) } })
          // 换了人就在回复末尾说一声，免得以为还是原来那个在答
          return candidate.position === 0 ? text : `${text}\n\n（${explainDecision({ position: candidate.position, candidates: ranked })}；这一轮由 ${opened.harness} 回答。）`
        } catch (error) {
          // 话没说、手没动就失败（没登录、没许可、额度用完、起不来）：当场换下一个，不让人先看一次报错
          const kind = started || turn.signal.aborted ? undefined : harnessEnvFailure((error as Error).message)
          const next = kind ? await openFrom(ranked.indexOf(candidate) + 1) : undefined
          if (!next?.opened.run) throw error
          candidate.excluded ??= kind
          Object.assign(answering, { harness: next.opened.harness, model: next.opened.model })
          return answer(turn, next)
        }
      }
      const answering = { ...first.opened, run: (turn: Parameters<Run>[0]) => answer(turn, first) }
      return answering
    },
  }
}

/** 默认用哪个：和节点同一套取法（docs/design/49 §1）。内置模板只是建议，不算数，免得没配过的人一开口就花掉本机订阅的额度。 */
async function defaultSelector(stores: ProjectStores, preferred?: HarnessSelector): Promise<HarnessSelector | undefined> {
  const { steward } = await loadRoleSources(stores.paths.agents, {}, () => undefined)
  return findHarness('steward', preferred, { config: stores.config, profiles: steward?.origin === 'space' ? profilesFromSources({ steward }) : {} })
}

/** 命令行版工具的用法：工具清单只列名字和第一句说明，参数让 agent 用 list 自己查，免得系统提示太长。 */
export function cliGuide(command: string, specs: ToolSpec[]): string {
  const bin = /^[\w./-]+$/.test(command) ? command : JSON.stringify(command)
  return [
    '## Meshonal 工具（命令行）',
    '这个运行环境接不了 MCP，Meshonal 的工具改用命令行调用，只在这一轮有效：',
    `- 看所有工具和参数：\`${bin} list\``,
    `- 调用：\`${bin} call <工具名> '<JSON 参数>'\`；参数长或带单引号时从 stdin 传：\`${bin} call <工具名> <<'EOF'\` 换行写 JSON 再换行写 \`EOF\``,
    '输出就是工具结果。查进度、需求、运行、风险这类问题，先调工具拿到证据再回答；命令跑不了就直说查不到，不要编。',
    '可用工具：',
    ...specs.map(spec => `- ${spec.name}：${spec.description.split(/(?<=[。.!！?？])|\n/)[0]!.trim()}`),
  ].join('\n')
}

/** 调命令行版工具的那次 shell 调用：工具本身经 MCP 回到 call() 已经记过一张卡，这里不再重复记。 */
function viaCli(event: HarnessEvent, command: string): boolean {
  return event.type === 'tool_call' && event.input.includes(command)
}

/**
 * 管家一轮可能连调几十次工具、推理模型想得久：只要还在出事件就等，总时长封顶 30 分钟；
 * 连续 5 分钟一个事件都没有才当卡住停掉。人随时可以自己点停止。
 */
export const STEWARD_TIMEOUT_MS = 30 * 60_000
export const STEWARD_IDLE_MS = 5 * 60_000
const isTimeout = (error?: string) => !!error && /Process timeout after/.test(error)

/** 上游模型排队满、限流或过载：不是配置问题，等一会儿重试或换模型。 */
const BUSY = /queue size is exceed|overloaded|rate.?limit|too many requests|\b(429|503|529)\b|try again later|server is busy/i

/** CLI 报错给人看：超时、上游繁忙分别说清怎么办；其余去掉 CLI 的日志行、进程信号，只留第一句。 */
export function failureText(name: string, reason: string): string {
  if (isTimeout(reason)) return `${name} ${STEWARD_TIMEOUT_MS / 60_000} 分钟内没有写完回复，已停止。可以调低推理强度、换个更快的模型，或把问题问得具体一些再试`
  if (BUSY.test(reason)) return `${name} 的上游模型现在太忙（排队已满或被限流），这一轮没写完。等一会儿点「重试」，或换一个模型`
  const lines = reason.split('\n').map((line) => line.trim()).filter(Boolean)
  const line = lines.find((l) => !/^\d{4}-\d\d-\d\dT\S+\s+(ERROR|WARN|INFO|DEBUG)\b/.test(l) && !/^Process (terminated|exited)/.test(l)) ?? lines[0] ?? reason
  return `${name} 回复失败：${line.length > 200 ? `${line.slice(0, 200)}…` : line}；请检查配置后重试`
}
