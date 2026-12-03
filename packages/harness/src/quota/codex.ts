import { spawn } from 'node:child_process'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { clampPct, formatWindowDuration, type AgentQuota, type QuotaCollectorOptions, type QuotaWindow } from './types.js'

const TAIL_BYTES = 512 * 1024
const APP_SERVER_TIMEOUT_MS = 8_000

export interface RawCodexWindow {
  used_percent?: number
  usedPercent?: number
  window_minutes?: number
  windowMinutes?: number
  resets_at?: number | string
  resetsAt?: number | string
}

export interface RawCodexRateLimits {
  plan_type?: string
  planType?: string
  limit_name?: string
  limitName?: string
  model_slug?: string
  modelSlug?: string
  credits?: { unlimited?: boolean }
  primary?: RawCodexWindow
  secondary?: RawCodexWindow
}

function parseWindow(raw: RawCodexWindow | undefined, fallbackId: string, fallbackLabel: string): QuotaWindow | undefined {
  if (!raw) return undefined
  const used = typeof raw.used_percent === 'number' ? raw.used_percent : typeof raw.usedPercent === 'number' ? raw.usedPercent : undefined
  if (used === undefined || !Number.isFinite(used)) return undefined
  const mins = typeof raw.window_minutes === 'number' ? raw.window_minutes : typeof raw.windowMinutes === 'number' ? raw.windowMinutes : 0
  const { id, label } = formatWindowDuration(mins, fallbackId, fallbackLabel)
  const rawReset = raw.resets_at ?? raw.resetsAt
  let resetsAt: string | undefined
  if (typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0) {
    resetsAt = new Date(rawReset > 1e12 ? rawReset : rawReset * 1000).toISOString()
  } else if (typeof rawReset === 'string' && Number.isFinite(Date.parse(rawReset))) {
    resetsAt = new Date(rawReset).toISOString()
  }
  return { id, label, remainingPct: clampPct(100 - used), ...(resetsAt ? { resetsAt } : {}) }
}

export function parseCodexRateLimits(
  raw: RawCodexRateLimits,
  updatedAt: string,
  source: 'rollout' | 'app-server',
): AgentQuota {
  const planRaw = raw.plan_type ?? raw.planType
  const plan = typeof planRaw === 'string' && planRaw.trim() ? planRaw.trim() : undefined
  const windows = [
    parseWindow(raw.primary, '5h', '5 小时窗口'),
    parseWindow(raw.secondary, 'weekly', '7 天窗口'),
  ].filter((item): item is QuotaWindow => item !== undefined)

  if (!windows.length) {
    return {
      harness: 'codex',
      name: 'Codex',
      plan: plan ?? (raw.credits?.unlimited ? '无限额度' : 'API 模式'),
      status: 'degraded',
      source,
      updatedAt,
      note: raw.credits?.unlimited ? '当前套餐无周期窗口限制' : '当前走 API 计费，无订阅周期窗口',
    }
  }
  const slug = raw.model_slug ?? raw.modelSlug
  return {
    harness: 'codex',
    name: 'Codex',
    ...(plan ? { plan } : {}),
    status: 'ok',
    source,
    updatedAt,
    pools: [{
      ...(raw.limit_name ?? raw.limitName ? { group: raw.limit_name ?? raw.limitName } : {}),
      ...(slug ? { models: [slug] } : {}),
      windows,
    }],
  }
}

async function listRolloutFiles(root: string, out: Array<{ path: string; mtimeMs: number; size: number }>, depth = 0): Promise<void> {
  if (depth > 4) return
  let entries: import('node:fs').Dirent[]
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = join(root, String(entry.name))
    if (entry.isDirectory()) {
      await listRolloutFiles(full, out, depth + 1)
    } else if (entry.isFile() && String(entry.name).startsWith('rollout-') && String(entry.name).endsWith('.jsonl')) {
      try {
        const info = await stat(full)
        if (info.size > 0) out.push({ path: full, mtimeMs: info.mtimeMs, size: info.size })
      } catch {}
    }
  }
}

async function readTail(filePath: string, size: number): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const start = Math.max(0, size - TAIL_BYTES)
    const length = size - start
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, start)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/** 0ms 本地文件快路径：逆序扫描最近 5 个 rollout-*.jsonl 尾部 512KB 的 token_count.rate_limits。 */
export async function readCodexRolloutQuota(codexHome: string): Promise<AgentQuota | undefined> {
  const files: Array<{ path: string; mtimeMs: number; size: number }> = []
  await listRolloutFiles(join(codexHome, 'sessions'), files)
  if (!files.length) return undefined
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const file of files.slice(0, 5)) {
    let text: string
    try { text = await readTail(file.path, file.size) } catch { continue }
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim()
      if (!line || !line.includes('"token_count"') || !line.includes('"rate_limits"')) continue
      try {
        const ev = JSON.parse(line) as { timestamp?: string; payload?: { type?: string; rate_limits?: RawCodexRateLimits } }
        if (ev.payload?.type !== 'token_count' || !ev.payload.rate_limits) continue
        const rl = ev.payload.rate_limits
        if (!rl.primary && !rl.secondary) continue
        const ts = ev.timestamp && Number.isFinite(Date.parse(ev.timestamp)) ? new Date(ev.timestamp).toISOString() : new Date(file.mtimeMs).toISOString()
        return parseCodexRateLimits(rl, ts, 'rollout')
      } catch {}
    }
  }
  return undefined
}

async function fetchCodexAppServerQuota(bin: string, updatedAt: string): Promise<AgentQuota | undefined> {
  return new Promise(resolve => {
    let settled = false
    const done = (value?: AgentQuota) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill('SIGKILL') } catch {}
      resolve(value)
    }
    const child = spawn(bin, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const timer = setTimeout(() => done(undefined), APP_SERVER_TIMEOUT_MS)
    child.once('error', () => done(undefined))
    child.once('exit', () => done(undefined))
    let buf = ''
    let step = 1
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line) as { id?: number; result?: { rateLimits?: RawCodexRateLimits }; error?: unknown }
          if (msg.id === 1 && step === 1) {
            step = 2
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } }) + '\n')
          } else if (msg.id === 2) {
            const rl = msg.result?.rateLimits
            done(rl ? parseCodexRateLimits(rl, updatedAt, 'app-server') : undefined)
            return
          }
        } catch {}
      }
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'meshonal', version: '0.1.0' } } }) + '\n')
  })
}

export async function collectCodexQuota(options: QuotaCollectorOptions = {}): Promise<AgentQuota | undefined> {
  const nowStr = (options.now ?? (() => new Date()))().toISOString()
  const home = options.home ?? homedir()
  const codexHome = options.codexHome ?? options.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? join(home, '.codex')
  const rollout = await readCodexRolloutQuota(codexHome)
  if (!options.allowCliProbe) return rollout
  const live = await fetchCodexAppServerQuota('codex', nowStr)
  return live ?? rollout
}
