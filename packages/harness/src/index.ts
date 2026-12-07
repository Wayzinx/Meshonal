import { resolve } from 'node:path'
import { createAcpHarness } from './acp/index.js'
import { acpCommand } from './acp/presets.js'
import type { HarnessAdapter, ModelProvider, MeshonalConfig } from '@meshonal/core'
import { createGeminiCliHarness } from './adapters/gemini-cli.js'
import { createCursorAgentHarness } from './adapters/cursor-agent.js'
import { createQwenCodeHarness } from './adapters/qwen-code.js'
import { createKimiCliHarness } from './adapters/kimi-cli.js'
import { createOpenCodeHarness } from './adapters/opencode.js'
import { createPiHarness } from './adapters/pi.js'
import { createCliHarness } from './adapters/cli-generic.js'
import { createClaudeCodeHarness } from './claude-code.js'
import { claudeAccountHarnessId, claudeAccountLauncher, claudeAccountsDir, discoverClaudeAccounts } from './claude-accounts.js'
import { agentSearchPath, agentSecretEnv } from './agent-setup.js'
import type { ClaudeCodeOptions } from './claude-code.js'
import { createCodexHarness, createTraeHarness } from './codex.js'
import type { CodexOptions } from './codex.js'
import { createDshHarness } from './dsh.js'
import type { DshOptions } from './dsh.js'
import { createNativeHarness } from './native/index.js'
import { createMockHarness } from './mock.js'
import type { MockScript } from './mock.js'

export { createGeminiCliHarness, createGeminiCliParser } from './adapters/gemini-cli.js'
export type { GeminiCliOptions } from './adapters/gemini-cli.js'
export { createCursorAgentHarness, createCursorAgentParser } from './adapters/cursor-agent.js'
export type { CursorAgentOptions } from './adapters/cursor-agent.js'
export { createQwenCodeHarness, createQwenCodeParser } from './adapters/qwen-code.js'
export type { QwenCodeOptions } from './adapters/qwen-code.js'
export { createKimiCliHarness, createKimiCliParser } from './adapters/kimi-cli.js'
export type { KimiCliOptions } from './adapters/kimi-cli.js'
export { createOpenCodeHarness, createOpenCodeParser } from './adapters/opencode.js'
export type { OpenCodeOptions } from './adapters/opencode.js'
export { createPiHarness, createPiParser } from './adapters/pi.js'
export type { PiOptions } from './adapters/pi.js'
export { createCliHarness, createCliParser, inferCliCapabilities } from './adapters/cli-generic.js'
export type { CliParserOptions } from './adapters/cli-generic.js'
export { createClaudeCodeHarness, createClaudeCodeParser } from './claude-code.js'
export { claudeAccountHarnessId, claudeAccountLauncher, claudeAccountsDir, discoverClaudeAccounts } from './claude-accounts.js'
export type { ClaudeAccount } from './claude-accounts.js'
export { AGENT_SETUP, agentSearchPath, agentSecretEnv, agentSecretName, describeInstall, managedAgentsDir } from './agent-setup.js'
export type { AgentKey, AgentSetupSpec, InstallRecipe } from './agent-setup.js'
export type { ClaudeCodeOptions } from './claude-code.js'
export { createCodexHarness, createCodexParser, createTraeHarness } from './codex.js'
export type { CodexOptions } from './codex.js'
export { listCodexFamilyModels, parseAcpSessionModels, parseCodexModels, parseTraeModels } from './model-list.js'
export { harnessCatalogInfo, RETIRED_HARNESSES } from './catalog-info.js'
export { createDshHarness, createDshParser } from './dsh.js'
export type { DshOptions } from './dsh.js'
export { createMockHarness, loadMockScript } from './mock.js'
export type { MockScript, MockStep } from './mock.js'
export { runProcess, extractJsonBlock, finalizeResult } from './process.js'
export type { ProcessOptions, ProcessResult } from './process.js'
export type { StreamParser } from './parse.js'
export * from './providers/index.js'
export { createNativeHarness } from './native/index.js'
export { providerConfig, withProviderPresets } from './providers/presets.js'
export { collectSecrets, createRedactor } from './redact.js'

export { createAcpHarness } from './acp/index.js'
export type { AcpOptions } from './acp/index.js'
export { deviceCatalogCommand, parseDeviceModels } from './device-models.js'
export { deviceStreamCommand, deviceLinkHarnesses, dshAppBin, antigravityCommands, optionalDeviceAcp, optionalAcp, type StreamCliId } from './device-command.js'
export { dshProvider } from './provider-injection.js'
export { ACP_PRESETS, acpCommand } from './acp/presets.js'
export * from './quota/index.js'

const commands = new WeakMap<HarnessAdapter, string[]>()
export function harnessCommand(harness: HarnessAdapter): string[] | undefined {
  const command = commands.get(harness)
  return command ? [...command] : undefined
}

export interface HarnessesOptions {
  /** 仅目录展示使用；不把停用项放回执行注册表。 */
  includeDisabled?: boolean
  config?: MeshonalConfig
  projectDir?: string
  /** native 使用已实例化的 provider（包括插件工厂）。 */
  providers?: Record<string, ModelProvider>
  geminiCli?: Parameters<typeof createGeminiCliHarness>[0]
  cursorAgent?: Parameters<typeof createCursorAgentHarness>[0]
  qwenCode?: Parameters<typeof createQwenCodeHarness>[0]
  kimiCli?: Parameters<typeof createKimiCliHarness>[0]
  openCode?: Parameters<typeof createOpenCodeHarness>[0]
  pi?: Parameters<typeof createPiHarness>[0]
  mockScript?: MockScript
  claudeCode?: ClaudeCodeOptions
  /** cca 账号目录；默认 $CLAUDE_ACCOUNTS_DIR 或 ~/.claude-accounts，MESHONAL_CLAUDE_ACCOUNTS=off 关闭 */
  claudeAccountsDir?: string
  trae?: CodexOptions
  codex?: CodexOptions
  dsh?: DshOptions
}

export function createHarnesses(options: HarnessesOptions = {}): Record<string, HarnessAdapter> {
  const localCommand = (command: string) => command.includes('/') && !command.startsWith('/') ? resolve(options.projectDir ?? process.cwd(), command) : command
  // agent 进程的 PATH 补上 Meshonal 装的目录和常见用户级目录；在设置页给这个 agent 填过的密钥按它自己读的变量名带上。
  // 用 getter 每次现读：运行时的适配器只在配置变化时重建，刚装好的 agent、刚填的 Key 不能等到重启才生效
  const agentEnv = (id: string): Record<string, string> => ({ PATH: agentSearchPath(), ...agentSecretEnv(id) })
  const lazyEnv = <T extends object>(target: T, env: () => Record<string, string>): T =>
    Object.defineProperty(target, 'env', { enumerable: true, configurable: true, get: env })
  const cliOptions = <T extends { bin?: string; env?: Record<string, string> }>(id: string, original: T | undefined): T => {
    const override = options.config?.harnessOverrides?.[id]
    const result = { ...original, ...(override?.command ? { bin: localCommand(override.command) } : {}) } as T
    return lazyEnv(result, () => ({ ...agentEnv(id), ...original?.env, ...override?.env }))
  }
  const harnesses: Record<string, HarnessAdapter> = {
    native: createNativeHarness({ providers: options.providers ?? options.config?.providers ?? {}, models: options.config?.models ?? {} }),
    mock: createMockHarness(options.mockScript ?? { steps: [] }),
    'claude-code': createClaudeCodeHarness(cliOptions('claude-code', options.claudeCode)),
    codex: createCodexHarness(cliOptions('codex', options.codex)),
    trae: createTraeHarness(cliOptions('trae', options.trae)),
    dsh: createDshHarness(cliOptions('dsh', options.dsh)),
    'gemini-cli': createGeminiCliHarness(cliOptions('gemini-cli', options.geminiCli)),
    'cursor-agent': createCursorAgentHarness(cliOptions('cursor-agent', options.cursorAgent)),
    'qwen-code': createQwenCodeHarness(cliOptions('qwen-code', options.qwenCode)),
    'kimi-cli': createKimiCliHarness(cliOptions('kimi-cli', options.kimiCli)),
    'opencode': createOpenCodeHarness(cliOptions('opencode', options.openCode)),
    pi: createPiHarness(cliOptions('pi', options.pi)),
  }
  const builtins: Array<[string, string | undefined, string]> = [
    ['claude-code', options.claudeCode?.bin, 'claude'], ['codex', options.codex?.bin, 'codex'], ['trae', options.trae?.bin, 'traecli'],
    ['dsh', options.dsh?.bin, options.config?.harnessOverrides?.dsh?.env?.DSH_BIN ?? options.dsh?.env?.DSH_BIN ?? process.env.DSH_BIN ?? 'dsh'],
    ['gemini-cli', options.geminiCli?.bin, 'gemini'], ['cursor-agent', options.cursorAgent?.bin, 'cursor-agent'],
    ['qwen-code', options.qwenCode?.bin, 'qwen'], ['kimi-cli', options.kimiCli?.bin, 'kimi'],
    ['opencode', options.openCode?.bin, 'opencode'], ['pi', options.pi?.bin, 'pi'],
  ]
  for (const [id, bin, fallback] of builtins) {
    commands.set(harnesses[id]!, [localCommand(options.config?.harnessOverrides?.[id]?.command ?? bin ?? fallback)])
  }
  // 每个 cca 账号一个变体（claude-code.pro / claude-code.max）：各自熔断、能互为降级，选择器里就是两个 harness
  for (const account of discoverClaudeAccounts(options.claudeAccountsDir ?? claudeAccountsDir())) {
    const id = claudeAccountHarnessId(account.name)
    const launcher = claudeAccountLauncher(account.name)
    harnesses[id] = createClaudeCodeHarness({ id, displayName: `Claude Code · ${account.name}`, launcher,
      env: { ...options.claudeCode?.env, ...options.config?.harnessOverrides?.[id]?.env } })
    commands.set(harnesses[id], launcher)
  }
  if (options.config?.harnessOverrides?.['claude-code']?.transport === 'acp') {
    const override = options.config.harnessOverrides['claude-code']!
    const command = acpCommand({ id: 'claude-code', kind: 'acp', preset: 'claude' })
    if (override.command) command[0] = localCommand(override.command)
    harnesses['claude-code'] = createAcpHarness({ id: 'claude-code', displayName: 'Claude Code', kind: 'acp', preset: 'claude',
      command, env: { ...options.claudeCode?.env, ...override.env } }, { projectDir: options.projectDir })
    commands.set(harnesses['claude-code'], command)
  }
  for (const config of options.config?.harnesses ?? []) {
    if (Object.hasOwn(harnesses, config.id)) throw new Error(`重复的 harness ID: ${config.id}`)
    const command = (config.kind === 'acp' ? acpCommand(config) : config.command).map((part, i) => i === 0 ? localCommand(part) : part)
    const adapter = config.kind === 'acp'
      ? createAcpHarness(lazyEnv({ ...config, command }, () => ({ ...agentEnv(config.preset ?? config.id), ...config.env })), { projectDir: options.projectDir })
      : createCliHarness(config, { projectDir: options.projectDir })
    commands.set(adapter, command)
    // defineProperty 避免社区 ID（如 __proto__）触发对象原型 setter。
    Object.defineProperty(harnesses, config.id, {
      value: adapter, enumerable: true, writable: true, configurable: true,
    })
  }
  // 删除后不会再被路由或探测；保留 ID 冲突检查，禁用不能借机覆盖内置实现。
  for (const [id, override] of Object.entries(options.config?.harnessOverrides ?? {})) {
    if (override.disabled && !options.includeDisabled) delete harnesses[id]
  }
  return harnesses
}
export { createProviderBridge } from './bridge/index.js'
export { PrivacySession, PrivacyMaskError, testPrivacyConfig, type PrivacyFinding } from './bridge/privacy.js'
export { ProviderGroupRouter, validateProviderGroups, type ResolvedGroupCandidate } from './bridge/router.js'
export { buildBridgeMiddlewares, createThinkTagsMiddleware, createReasoningLoopGuardMiddleware, LoopAbortError } from './bridge/middleware.js'
export { geminiEndpoint, geminiUpstreamBody, geminiUpstreamEvents } from './bridge/gemini.js'
export { HerdrSocketClient, resolveRuntimeEngine, detectTerminalMenuPrompt, discoverExternalSessions, buildTakeoverResumeArgs, defaultHerdrSocketPath, type HerdrPaneInfo, type HerdrPaneState, type RuntimeEngineStatus } from './runtime-engine.js'
