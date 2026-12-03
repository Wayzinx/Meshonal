import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { clampPct, type AgentQuota, type QuotaCollectorOptions, type QuotaWindow } from './types.js'

const execFileAsync = promisify(execFile)
const CLAUDE_STATUS_TIMEOUT_MS = 8_000

interface RawClaudeStatusline {
  plan?: string
  updated_at?: string
  rate_limits?: {
    five_hour?: { used_percentage?: number; resets_at?: number | string }
    seven_day?: { used_percentage?: number; resets_at?: number | string }
  }
}

function parseReset(raw: number | string | undefined): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(raw > 1e12 ? raw : raw * 1000).toISOString()
  }
  if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) return new Date(raw).toISOString()
  return undefined
}

/** 只读解析用户显式开启的 Claude statusline 缓存 JSON，绝不修改 ~/.claude/settings.json。 */
export function parseClaudeStatuslineQuota(rawText: string, now: Date): AgentQuota | undefined {
  let data: RawClaudeStatusline
  try { data = JSON.parse(rawText) as RawClaudeStatusline } catch { return undefined }
  if (!data?.rate_limits) return undefined
  const windows: QuotaWindow[] = []
  const fh = data.rate_limits.five_hour
  if (fh && typeof fh.used_percentage === 'number' && Number.isFinite(fh.used_percentage)) {
    const resetsAt = parseReset(fh.resets_at)
    windows.push({ id: '5h', label: '5 小时窗口', remainingPct: clampPct(100 - fh.used_percentage), ...(resetsAt ? { resetsAt } : {}) })
  }
  const sd = data.rate_limits.seven_day
  if (sd && typeof sd.used_percentage === 'number' && Number.isFinite(sd.used_percentage)) {
    const resetsAt = parseReset(sd.resets_at)
    windows.push({ id: 'weekly', label: '7 天窗口', remainingPct: clampPct(100 - sd.used_percentage), ...(resetsAt ? { resetsAt } : {}) })
  }
  if (!windows.length) return undefined
  const updatedAt = data.updated_at && Number.isFinite(Date.parse(data.updated_at)) ? new Date(data.updated_at).toISOString() : now.toISOString()
  return {
    harness: 'claude-code',
    name: 'Claude Code',
    plan: data.plan ? `${data.plan} · 状态行同步` : '状态行同步',
    status: 'ok',
    source: 'statusline',
    updatedAt,
    pools: [{ windows }],
  }
}

async function claudeUsesCustomApi(claudeConfigDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env.ANTHROPIC_BASE_URL?.trim()) return true
  try {
    const settings = JSON.parse(await readFile(join(claudeConfigDir, 'settings.json'), 'utf8')) as { env?: Record<string, unknown> }
    const base = settings.env?.ANTHROPIC_BASE_URL
    return typeof base === 'string' && base.trim().length > 0
  } catch {
    return false
  }
}

async function readClaudeStatuslineCache(cacheDir: string | undefined, now: Date): Promise<AgentQuota | undefined> {
  if (!cacheDir) return undefined
  try {
    const text = await readFile(join(cacheDir, 'claude-statusline.json'), 'utf8')
    return parseClaudeStatuslineQuota(text, now)
  } catch {
    return undefined
  }
}

export async function collectClaudeQuota(options: QuotaCollectorOptions = {}): Promise<AgentQuota | undefined> {
  const now = (options.now ?? (() => new Date()))()
  const nowStr = now.toISOString()
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const claudeDir = options.claudeConfigDir ?? env.CLAUDE_CONFIG_DIR ?? join(home, '.claude')

  const fromStatusline = await readClaudeStatuslineCache(options.cacheDir, now)
  if (fromStatusline) return fromStatusline

  const customApi = await claudeUsesCustomApi(claudeDir, env)
  if (customApi) {
    return {
      harness: 'claude-code',
      name: 'Claude Code',
      plan: 'API / 网关模式',
      status: 'degraded',
      source: 'auth-status',
      updatedAt: nowStr,
      note: '当前走自定义 API 通道，无订阅周期窗口',
    }
  }
  if (!options.allowCliProbe) return undefined

  // 非侵入只读检查登录态，彻底丢弃任何邮箱 / 组织 / 账号 ID 等 PII。
  try {
    const run = options.execCli ?? (async (bin, args, timeout) => {
      try {
        const { stdout, stderr } = await execFileAsync(bin, args, { timeout })
        return { stdout, stderr, exitCode: 0 }
      } catch (error) {
        const err = error as { stdout?: string; stderr?: string; code?: number }
        return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: typeof err.code === 'number' ? err.code : 1 }
      }
    })
    const res = await run('claude', ['auth', 'status'], CLAUDE_STATUS_TIMEOUT_MS)
    if (res.exitCode !== 0 && !res.stdout.trim()) return undefined
    let plan: string | undefined
    try {
      const parsed = JSON.parse(res.stdout) as { subscriptionType?: string; authMethod?: string; loggedIn?: boolean }
      if (parsed.loggedIn === false) {
        return { harness: 'claude-code', name: 'Claude Code', status: 'degraded', source: 'auth-status', updatedAt: nowStr, note: '未登录 Claude 订阅账号' }
      }
      if (typeof parsed.subscriptionType === 'string' && parsed.subscriptionType.trim()) plan = parsed.subscriptionType.trim()
      else if (parsed.authMethod === 'api_key') {
        return { harness: 'claude-code', name: 'Claude Code', plan: 'API 模式', status: 'degraded', source: 'auth-status', updatedAt: nowStr, note: '当前走 API 计费，无订阅周期窗口' }
      }
    } catch {}
    return {
      harness: 'claude-code',
      name: 'Claude Code',
      ...(plan ? { plan } : {}),
      status: 'optin',
      source: 'auth-status',
      updatedAt: nowStr,
      note: '已登录订阅账号；如需精确周期剩余比例，请启用可选 statusline 本地缓存',
    }
  } catch {
    return undefined
  }
}
