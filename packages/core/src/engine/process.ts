import { spawn } from 'node:child_process'
import { childEnv } from '../util/child-env.js'

export function command(run: string, cwd: string, env: Record<string, string>, signal?: AbortSignal): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    const grouped = process.platform !== 'win32'
    const child = spawn('sh', ['-c', run], { cwd, env: childEnv(env), detached: grouped })
    let output = ''
    let settled = false
    let stopping = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      settled = true
      signal?.removeEventListener('abort', abort)
      if (timer) clearTimeout(timer)
    }
    const terminate = (kind: NodeJS.Signals) => {
      if (!child.pid) return
      try {
        if (grouped) process.kill(-child.pid, kind)
        else child.kill(kind)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    const abort = () => {
      if (settled || stopping) return
      stopping = true
      try { terminate('SIGTERM') } catch (error) { cleanup(); reject(error); return }
      // 只杀 shell 会留下后台任务；等待短暂退出窗口后收掉整个进程组。
      timer = setTimeout(() => {
        try { terminate('SIGKILL') } catch (error) { cleanup(); reject(error); return }
        cleanup()
        reject(signal?.reason ?? new Error('命令已取消'))
      }, 100)
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const collect = (chunk: Buffer) => { output = Buffer.from(output + chunk.toString()).subarray(-4096).toString() }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', (error) => { if (!settled && !stopping) { cleanup(); reject(error) } })
    child.on('close', (code) => { if (!settled && !stopping) { cleanup(); resolve({ code: code ?? -1, output }) } })
  })
}

/** 单次运行的并发名额；同时有几个在等时，优先级高的先进，相同则先来先进。 */
export class Semaphore {
  private count = 0
  private readonly waiters: Array<{ priority: number; resume: () => void }> = []
  constructor(private limit: number) {}
  setLimit(limit: number): void { this.limit = limit }
  async use<T>(fn: () => Promise<T>, priority = 0): Promise<T> {
    if (this.count >= this.limit) await this.queue(priority)
    else this.count++
    try { return await fn() } finally { this.leave() }
  }
  /** 占着名额干等（等额度恢复）时先让出来，等完再排回来。 */
  async yield<T>(fn: () => Promise<T>, priority = 0): Promise<T> {
    this.leave()
    try { return await fn() } finally {
      if (this.count >= this.limit) await this.queue(priority)
      else this.count++
    }
  }
  private queue(priority: number): Promise<void> {
    return new Promise((resume) => {
      const at = this.waiters.findIndex((waiter) => waiter.priority < priority)
      this.waiters.splice(at < 0 ? this.waiters.length : at, 0, { priority, resume })
    })
  }
  private leave(): void {
    const next = this.waiters.shift()
    if (next) next.resume()
    else this.count--
  }
}
