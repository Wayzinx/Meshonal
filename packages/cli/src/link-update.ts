import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, constants, copyFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 构建时由 link-download.mjs 替换为 16 位十六进制内容指纹；开发态保持占位符。 */
export const LINK_BUILD_ID = '__MESHONAL_LINK_BUILD_ID__'
const BUILD_ID_RE = /^[a-f0-9]{16}$/
export const MAX_LINK_BUNDLE_BYTES = 4 * 1024 * 1024
const SHA256_RE = /^[a-f0-9]{64}$/i

export interface LinkUpdateDirective {
  buildId: string
  sha256: string
  bytes?: number
}

export function currentLinkBuildId(): string | undefined {
  return BUILD_ID_RE.test(LINK_BUILD_ID) ? LINK_BUILD_ID : undefined
}

export function isManagedLinkService(): boolean {
  return process.env.MESHONAL_LINK_MANAGED === '1'
}

export async function canSelfUpdateScript(scriptPath = process.argv[1], force = false): Promise<boolean> {
  if (!force && !currentLinkBuildId()) return false
  if (!scriptPath || !scriptPath.endsWith('.mjs')) return false
  const target = resolve(scriptPath)
  try {
    const info = await stat(target)
    if (!info.isFile()) return false
    await access(target, constants.W_OK)
    await access(dirname(target), constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function parseLinkUpdateDirective(raw: unknown): LinkUpdateDirective | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const item = raw as Record<string, unknown>
  if (typeof item.buildId !== 'string' || !/^[A-Za-z0-9._-]{4,64}$/.test(item.buildId)) return undefined
  if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) return undefined
  const bytes = typeof item.bytes === 'number' && Number.isSafeInteger(item.bytes) && item.bytes > 0 ? item.bytes : undefined
  return { buildId: item.buildId, sha256: item.sha256.toLowerCase(), ...(bytes ? { bytes } : {}) }
}

export interface ApplySelfUpdateOptions {
  scriptPath: string
  data: Buffer
  expectedSha256: string
  execPath?: string
  verifyHelp?: boolean
}

/**
 * 防变砖四步原子替换：大小与 SHA-256 校验 → 写同目录临时文件 → node --check (+ --help) 预检 → 备份 .bak 后原子 rename。
 */
export async function applyLinkSelfUpdate(options: ApplySelfUpdateOptions): Promise<{ backupPath: string }> {
  const { data, execPath = process.execPath, verifyHelp = true } = options
  const expected = options.expectedSha256.toLowerCase()
  if (!SHA256_RE.test(expected)) throw new Error('升级包 SHA-256 格式不合法')
  if (data.length === 0 || data.length > MAX_LINK_BUNDLE_BYTES) {
    throw new Error(`升级包大小超出允许范围（${data.length} bytes）`)
  }
  const actual = createHash('sha256').update(data).digest('hex')
  if (actual !== expected) {
    throw new Error(`升级包校验失败：期望 ${expected.slice(0, 12)}，实际 ${actual.slice(0, 12)}`)
  }
  const target = resolve(options.scriptPath)
  const dir = dirname(target)
  const tmp = join(dir, `.meshonal-link.tmp.${process.pid}.${Date.now()}.mjs`)
  const backupPath = `${target}.bak`
  await writeFile(tmp, data, { mode: 0o755 })
  try {
    await execFileAsync(execPath, ['--check', tmp], { timeout: 10_000 })
    if (verifyHelp) {
      await execFileAsync(execPath, [tmp, '--help'], { timeout: 8_000 })
    }
    await copyFile(target, backupPath).catch(() => {})
    await rename(tmp, target)
    return { backupPath }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw new Error(`Link 升级预检或替换失败：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

export function restartLinkProcess(scriptPath: string, args: string[], execPath = process.execPath): void {
  if (isManagedLinkService()) {
    // launchd KeepAlive / systemd Restart=always 会在干净退出后自动拉起新版。
    return
  }
  const child = spawn(execPath, [resolve(scriptPath), ...args], {
    stdio: 'inherit',
    detached: false,
  })
  child.on('exit', (code) => {
    process.exitCode = code ?? 0
  })
}
