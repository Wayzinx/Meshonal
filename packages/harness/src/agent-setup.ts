import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { localSecretValues } from '@meshonal/core'

/**
 * 每个 agent 怎么装、怎么登录、能填哪些密钥（docs/design/42）。
 * Hub 和设备端共用这一张表：安装只按 agent id 选表里的配方执行，绝不执行别处传来的命令。
 * 安装方式按顺序取第一个可用的：npm 装进 Meshonal 自己的目录（不碰全局、不要 sudo），没有 npm 包的才用厂商安装脚本。
 */
export type InstallRecipe =
  | { kind: 'npm'; package: string }
  | { kind: 'script'; url: string; shell: 'bash' | 'sh' }
  | { kind: 'uv'; package: string }

export interface AgentKey {
  /** agent 读的环境变量 */
  env: string
  label: string
}

export interface AgentSetupSpec {
  bin: string
  install: InstallRecipe[]
  /** 没有自动安装配方时给人看的说明 */
  manual?: string
  keys?: AgentKey[]
  login?: { argv: string[]; env?: Record<string, string>; hint: string }
}

export const AGENT_SETUP: Record<string, AgentSetupSpec> = {
  'claude-code': {
    bin: 'claude',
    install: [{ kind: 'npm', package: '@anthropic-ai/claude-code' }, { kind: 'script', url: 'https://claude.ai/install.sh', shell: 'bash' }],
    keys: [
      { env: 'CLAUDE_CODE_OAUTH_TOKEN', label: '订阅长期令牌（在已登录的电脑上运行 claude setup-token 生成）' },
      { env: 'ANTHROPIC_API_KEY', label: 'Anthropic API Key（按量计费，不走订阅）' },
    ],
    login: { argv: ['claude', 'auth', 'login'], hint: '在这台电脑的终端里运行，按提示在浏览器里授权' },
  },
  codex: {
    bin: 'codex',
    install: [{ kind: 'npm', package: '@openai/codex' }, { kind: 'script', url: 'https://chatgpt.com/codex/install.sh', shell: 'sh' }],
    login: { argv: ['codex', 'login', '--device-auth'], hint: '终端会给出网址和设备码，在任意浏览器里打开并输入' },
  },
  trae: {
    bin: 'traecli',
    install: [],
    manual: 'TRAE CLI 没有公开安装包，请按 TRAE 内部文档安装后登录',
    login: { argv: ['traecli', 'login'], hint: '在这台电脑的终端里运行；装了 TRAE App 的可以用 traecli login --from-app' },
  },
  dsh: {
    bin: 'dsh',
    install: [{ kind: 'npm', package: '@deepseek-ai/dsh' }],
    keys: [{ env: 'DEEPSEEK_API_KEY', label: 'DeepSeek API Key（platform.deepseek.com 创建）' }],
  },
  'gemini-cli': {
    bin: 'gemini',
    install: [{ kind: 'npm', package: '@google/gemini-cli' }],
    keys: [{ env: 'GEMINI_API_KEY', label: 'Gemini API Key（Google AI Studio 创建）' }],
    login: { argv: ['gemini'], hint: '首次运行选「Login with Google」，完成后退出即可' },
  },
  'cursor-agent': {
    bin: 'cursor-agent',
    install: [{ kind: 'script', url: 'https://cursor.com/install', shell: 'bash' }],
    keys: [{ env: 'CURSOR_API_KEY', label: 'Cursor API Key（Cursor 后台 Integrations 页创建）' }],
    login: { argv: ['cursor-agent', 'login'], env: { NO_OPEN_BROWSER: '1' }, hint: '终端会打印登录网址，在任意浏览器里打开完成授权' },
  },
  'qwen-code': {
    bin: 'qwen',
    install: [{ kind: 'npm', package: '@qwen-code/qwen-code' }],
    login: { argv: ['qwen'], hint: '首次运行选 Qwen OAuth 登录，完成后退出即可' },
  },
  'kimi-cli': {
    bin: 'kimi',
    install: [{ kind: 'uv', package: 'kimi-cli' }],
    login: { argv: ['kimi'], hint: '运行后输入 /login 完成登录' },
  },
  opencode: {
    bin: 'opencode',
    install: [{ kind: 'npm', package: 'opencode-ai' }, { kind: 'script', url: 'https://opencode.ai/install', shell: 'bash' }],
    login: { argv: ['opencode', 'auth', 'login'], hint: '选一个模型提供方并按提示登录或填 key' },
  },
  pi: {
    bin: 'pi',
    install: [{ kind: 'npm', package: '@earendil-works/pi-coding-agent' }],
    login: { argv: ['pi'], hint: '运行后输入 /login 选择提供方' },
  },
  antigravity: {
    bin: 'agy',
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
 * Hub 常由 launchd / 服务拉起，PATH 里没有 ~/.local/bin，厂商脚本恰好装在那里。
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

/** 本机密钥库里给这个 agent 填过的密钥，按 agent 自己读的变量名注入。 */
export function agentSecretEnv(harness: string, spec: AgentSetupSpec | undefined = AGENT_SETUP[harness]): Record<string, string> {
  if (!spec?.keys?.length) return {}
  let local: Record<string, string>
  try { local = localSecretValues() } catch { return {} }
  const env: Record<string, string> = {}
  for (const key of spec.keys) {
    const value = local[agentSecretName(harness, key.env)]
    if (value?.trim()) env[key.env] = value
  }
  return env
}

/** 给人看的安装命令（确认弹窗里照抄这一句）。 */
export function describeInstall(recipe: InstallRecipe, env: NodeJS.ProcessEnv = process.env): string {
  if (recipe.kind === 'npm') return `npm install -g --prefix ${managedAgentsDir(env)} ${recipe.package}`
  if (recipe.kind === 'uv') return `uv tool install ${recipe.package}`
  return `curl -fsSL ${recipe.url} | ${recipe.shell}`
}
