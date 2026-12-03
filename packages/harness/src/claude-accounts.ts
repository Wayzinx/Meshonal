import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 多账号 Claude Code（cca 约定）：账号目录里每个账号是 <name>.token（OAuth 订阅）或 <name>.env（网关），
 * 外加 <name>.config 作 CLAUDE_CONFIG_DIR。只看文件名，不读内容：令牌、网关密钥和出口代理都留给用户自己的 cca 处理。
 */
export interface ClaudeAccount { name: string; mode: 'gateway' | 'oauth' }

const ACCOUNT_FILE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,31})\.(token|env)$/

export function claudeAccountsDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.MESHONAL_CLAUDE_ACCOUNTS === 'off') return undefined
  return env.CLAUDE_ACCOUNTS_DIR || join(homedir(), '.claude-accounts')
}

export function discoverClaudeAccounts(dir = claudeAccountsDir()): ClaudeAccount[] {
  if (!dir) return []
  let files: string[]
  try { files = readdirSync(dir) } catch { return [] }
  const accounts = new Map<string, ClaudeAccount>()
  for (const file of files) {
    const match = ACCOUNT_FILE.exec(file)
    if (!match) continue
    // 有 .env 就是网关账号（cca 也是先看 .env），只有 .token 才是 OAuth 订阅
    const gateway = match[2] === 'env' || accounts.get(match[1]!)?.mode === 'gateway'
    accounts.set(match[1]!, { name: match[1]!, mode: gateway ? 'gateway' : 'oauth' })
  }
  return [...accounts.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 经用户的 cca 启动：cca 是登录 shell 里的函数，要用交互 shell 才加载得到。
 * OAuth 账号的出口代理和 IP 校验都在 cca 里，绕过它直接塞令牌会让请求从别的出口出去，所以一律走它。
 */
export function claudeAccountLauncher(name: string, shell = process.env.SHELL || '/bin/zsh'): string[] {
  return [shell, '-ic', 'cca "$@"', 'cca', name]
}

export const claudeAccountHarnessId = (name: string) => `claude-code.${name}`
