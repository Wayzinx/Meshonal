import { open, stat, unlink, type FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { sha256 } from '../util/hash.js'

interface Owner { pid?: number; host?: string }
interface Observed { identity: string; owner: Owner; dead: boolean }

/**
 * 建文件和写进持有者是两步，正好在中间被杀就留下一个空文件：里面没有进程号，按持有者判活永远等不到头。
 * 活着的持有者几毫秒内就会写好，空了一分钟的只能是遗留。
 */
const EMPTY_STALE_MS = 60_000

function parseOwner(text: string): Owner {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' ? value as Owner : {}
  } catch { return {} }
}

export function ownerIsDead(owner: Owner): boolean {
  if (owner.host !== undefined && owner.host !== hostname()) return false
  if (!Number.isSafeInteger(owner.pid) || owner.pid! <= 0) return false
  try { process.kill(owner.pid!, 0); return false } catch (error) {
    // EPERM 和其他无法确认的错误都不能证明进程已退出。
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** 还活着的持有者；文件不在、持有者已退出都是 undefined。 */
export async function liveProcessOwner(file: string): Promise<Owner | undefined> {
  const seen = await observe(file)
  return seen?.dead ? undefined : seen?.owner
}

async function observe(file: string): Promise<Observed | undefined> {
  let handle: FileHandle | undefined
  try {
    handle = await open(file, 'r')
    const info = await handle.stat({ bigint: true })
    const text = await handle.readFile('utf8')
    const owner = parseOwner(text)
    return {
      identity: sha256(`${info.dev}:${info.ino}:${info.birthtimeNs}:${text}`), owner,
      dead: text ? ownerIsDead(owner) : Date.now() - Number(info.mtimeMs) > EMPTY_STALE_MS,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return { identity: '', owner: {}, dead: false }
  } finally { await handle?.close() }
}

async function stillAt(file: string, handle: FileHandle): Promise<boolean> {
  const [mine, current] = await Promise.all([handle.stat({ bigint: true }), stat(file, { bigint: true }).catch(() => undefined)])
  return current?.ino === mine.ino && current.dev === mine.dev
}

type Acquisition = { release: () => Promise<void> } | { owner: Owner }

export async function acquireProcessFile(file: string, extra: Record<string, unknown> = {}): Promise<Acquisition> {
  for (;;) {
    let handle: FileHandle
    const startedAt = Date.now()
    try { handle = await open(file, 'wx') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const before = await observe(file)
      if (!before) continue
      if (!before.dead) return { owner: before.owner }
      // 每一代文件有独立的回收锁：旧等待者不会与新一代的回收者共用互斥身份。
      // 持有回收锁后重读身份，再删死锁；其他回收者不能在重读与 unlink 间替换它。
      // 回收锁崩溃遗留时递归使用同一协议，绝不按时间或直接 unlink 抢回收锁。
      const guard = join(dirname(file), `${sha256(file + before.identity)}.reclaim`)
      const acquired = await acquireProcessFile(guard)
      if (!('release' in acquired)) return { owner: acquired.owner }
      try {
        const current = await observe(file)
        if (current?.identity === before.identity && current.dead) await unlink(file)
      } finally { await acquired.release() }
      continue
    }
    try { await handle.writeFile(JSON.stringify({ ...extra, pid: process.pid, host: hostname() })) } catch (error) {
      await handle.close()
      await unlink(file)
      throw error
    }
    // 电脑正好在两步之间睡着：醒来时这个空文件可能已经被别人回收，路径上不再是自己这份就重新来
    if (Date.now() - startedAt > EMPTY_STALE_MS && !await stillAt(file, handle)) {
      await handle.close()
      continue
    }
    return { release: async () => { try { await unlink(file) } finally { await handle.close() } } }
  }
}
