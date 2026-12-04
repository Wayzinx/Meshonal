import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/**
 * 每个 agent 怎么装、怎么登录、能填哪些密钥（docs/design/42）。
 * Hub 与设备端（含零依赖单文件 meshonal-link.mjs）共用这一张表：
 * 安装只按 agent id 选表里的配方执行，绝不执行别处传来的命令。
 * 仅依赖 Node 内置模块，确保单文件 Link 构建保持零外部依赖。
 */
export type AgentSetupState = 'ready' | 'auth_unknown' | 'missing' | 'needs_login' | 'installing' | 'error'

export type InstallRecipe =
  | { kind: 'npm'; package: string }
  | { kind: 'script'; url: string; shell: 'bash' | 'sh' }
  | { kind: 'uv'; package: string }

export interface AgentKey {
  /** agent 读的环境变量 */
  env: string
  label: string
}

export interface AgentLoginSpec {
  argv: string[]
  env?: Record<string, string>
  hint: string
  /** 是否支持在远端无头设备上拉起登录并向 Web 回传网址 / 设备码（docs/design/42 §6） */
  supportsDeviceLogin?: boolean
}

export interface AgentSetupSpec {
  bin: string
  displayName: string
  transport?: 'cli' | 'acp'
  install: InstallRecipe[]
  /** 没有自动安装配方时给人看的说明 */
  manual?: string
  keys?: AgentKey[]
  login?: AgentLoginSpec
}

export interface DeviceAgentKeyStatus {
  env: string
  label: string
  present: boolean
}

export type DeviceSetupKind = 'install' | 'set-key' | 'delete-key' | 'login' | 'probe' | 'list-models'
export type DeviceSetupStatus = 'queued' | 'running' | 'waiting_auth' | 'succeeded' | 'failed'

/** Hub 通过 /poll 下发给远端设备的挂起配置指令（绝不携带任意命令）。 */
export interface DeviceSetupDirective {
  id: string
  kind: DeviceSetupKind
  agent: string
  /** 仅用于 set-key / delete-key，且必须属于内置 AGENT_SETUP[agent].keys 白名单。 */
  env?: string
  /** 仅用于一次性 set-key 下发；Hub 仅存内存并在设备领取后立即销毁，绝不落盘。 */
  value?: string
}

/** 挂起配置任务状态视图（供 Web 轮询展示安装日志、设备登录码与模型探测结果）。 */
export interface DeviceSetupTaskView {
  id: string
  nodeId: string
  kind: DeviceSetupKind
  agent: string
  env?: string
  status: DeviceSetupStatus
  command?: string
  log: string[]
  startedAt: string
  updatedAt: string
  endedAt?: string
  version?: string
  models?: string[]
  authUrl?: string
  deviceCode?: string
  error?: string
}

export const AGENT_SETUP: Record<string, AgentSetupSpec> = {
  'claude-code': {
    bin: 'claude',
    displayName: 'Claude Code',
    transport: 'cli',
    install: [{ kind: 'npm', package: '@anthropic-ai/claude-code' }, { kind: 'script', url: 'https://claude.ai/install.sh', shell: 'bash' }],
    keys: [
      { env: 'CLAUDE_CODE_OAUTH_TOKEN', label: '订阅长期令牌（在已登录的电脑上运行 claude setup-token 生成）' },
      { env: 'ANTHROPIC_API_KEY', label: 'Anthropic API Key（按量计费，不走订阅）' },
    ],
    login: { argv: ['claude', 'auth', 'login'], hint: '在这台电脑的终端里运行，按提示在浏览器里授权', supportsDeviceLogin: true },
  },
  codex: {
    bin: 'codex',
    displayName: 'Codex',
    transport: 'cli',
    install: [{ kind: 'npm', package: '@openai/codex' }, { kind: 'script', url: 'https://chatgpt.com/codex/install.sh', shell: 'sh' }],
    keys: [{ env: 'OPENAI_API_KEY', label: 'OpenAI API Key（按量计费，不走 ChatGPT 订阅）' }],
    login: { argv: ['codex', 'login', '--device-auth'], hint: '终端会给出网址和设备码，在任意浏览器里打开并输入', supportsDeviceLogin: true },
  },
  trae: {
    bin: 'traecli',
    displayName: 'TRAE CLI',
    transport: 'cli',
    install: [],
    manual: 'TRAE CLI 没有公开安装包，请按 TRAE 内部文档安装后登录',
    login: { argv: ['traecli', 'login'], hint: '在这台电脑的终端里运行；装了 TRAE App 的可以用 traecli login --from-app' },
  },
  dsh: {
    bin: 'dsh',
    displayName: 'DeepSeek Harness',
    transport: 'cli',
    install: [{ kind: 'npm', package: '@deepseek-ai/dsh' }],
    keys: [{ env: 'DEEPSEEK_API_KEY', label: 'DeepSeek API Key（platform.deepseek.com 创建）' }],
  },
  'gemini-cli': {
    bin: 'gemini',
    displayName: 'Gemini CLI',
    transport: 'cli',
    install: [{ kind: 'npm', package: '@google/gemini-cli' }],
    keys: [{ env: 'GEMINI_API_KEY', label: 'Gemini API Key（Google AI Studio 创建）' }],
    login: { argv: ['gemini'], hint: '首次运行选「Login with Google」，完成后退出即可' },
  },
  'cursor-agent': {
    bin: 'cursor-agent',
    displayName: 'Cursor Agent',
    transport: 'cli',
    install: [{ kind: 'script', url: 'https://cursor.com/install', shell: 'bash' }],
    keys: [{ env: 'CURSOR_API_KEY', label: 'Cursor API Key（Cursor 后台 Integrations 页创建）' }],
    login: { argv: ['cursor-agent', 'login'], env: { NO_OPEN_BROWSER: '1' }, hint: '终端会打印登录网址，在任意浏览器里打开完成授权', supportsDeviceLogin: true },
  },
  'qwen-code': {
    bin: 'qwen',
    displayName: 'Qwen Code',
    transport: 'cli',
    install: [{ kind: 'npm', package: '@qwen-code/qwen-code' }],
    login: { argv: ['qwen'], hint: '首次运行选 Qwen OAuth 登录，完成后退出即可' },
  },
  'kimi-cli': {
    bin: 'kimi',
    displayName: 'Kimi CLI',
    transport: 'cli',
    install: [{ kind: 'uv', package: 'kimi-cli' }],
    login: { argv: ['kimi'], hint: '运行后输入 /login 完成登录' },
  },
  opencode: {
    bin: 'opencode',
    displayName: 'OpenCode',
    transport: 'cli',
    install: [{ kind: 'npm', package: 'opencode-ai' }, { kind: 'script', url: 'https://opencode.ai/install', shell: 'bash' }],
    login: { argv: ['opencode', 'auth', 'login'], hint: '选一个模型提供方并按提示登录或填 key' },
  },
  pi: {
    bin: 'pi',
    displayName: 'Pi',
    transport: 'cli',
    install: [{ kind: 'npm', package: '@earendil-works/pi-coding-agent' }],
    login: { argv: ['pi'], hint: '运行后输入 /login 选择提供方' },
  },
  antigravity: {
    bin: 'agy',
    displayName: 'Antigravity',
    transport: 'acp',
    install: [{ kind: 'script', url: 'https://antigravity.google/cli/install.sh', shell: 'bash' }],
    login: { argv: ['agy'], hint: '首次运行用 Google 账号登录，完成后退出即可' },
  },
}

/** Meshonal 自己装 agent 的目录：npm 前缀，可执行文件在 bin 下。 */
export function managedAgentsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MESHONAL_AGENTS_DIR || join(homedir(), '.meshonal', 'agents')
}

/**
 * agent 进程用的 PATH：原 PATH 优先（用户自己装的版本说了算），后面补 Meshonal 装的目录和常见的用户级安装目录。
 * Hub 与 Link 常由 launchd / systemd 拉起，PATH 里没有 ~/.local/bin，厂商脚本恰好装在那里。
 */
export function agentSearchPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = homedir()
  const extra = [join(managedAgentsDir(env), 'bin'), join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  const current = (env.PATH ?? '').split(delimiter).filter(Boolean)
  return [...current, ...extra.filter(dir => !current.includes(dir) && existsSync(dir))].join(delimiter)
}

/** 在本机密钥库里给某个 agent 存密钥用的名字：按 agent 隔开，provider 的 ANTHROPIC_API_KEY 不会把 Claude Code 悄悄切到按量计费。 */
export function agentSecretName(harness: string, env: string): string {
  return `MESHONAL_${harness.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${env}`
}

/** 给人看的安装命令（确认弹窗里照抄这一句）。 */
export function describeInstall(recipe: InstallRecipe, env: NodeJS.ProcessEnv = process.env): string {
  if (recipe.kind === 'npm') return `npm install -g --prefix ${managedAgentsDir(env)} ${recipe.package}`
  if (recipe.kind === 'uv') return `uv tool install ${recipe.package}`
  return `curl -fsSL ${recipe.url} | ${recipe.shell}`
}

/** 给人看的登录命令（支持替换为解析到的绝对可执行路径）。 */
export function formatLoginCommand(login: AgentLoginSpec, resolvedBin?: string): string {
  const [bin, ...args] = login.argv
  const quote = (s: string) => /^[a-zA-Z0-9_./=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`
  return [...Object.entries(login.env ?? {}).map(([k, v]) => `${k}=${quote(v)}`), ...[resolvedBin ?? bin!, ...args].map(quote)].join(' ')
}
