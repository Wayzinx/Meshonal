// 首次 poll 不等慢 CLI；同一设备最多同时开两个目录探测。手动刷新/换账号后，旧请求的结果不能盖回去。
export interface DeviceModelReader { identity: string; read: () => Promise<string[]> }
interface Entry { identity: string; expires: number }
export class WorkerModelCache {
  readonly models = new Map<string, string[]>()
  private entries = new Map<string, Entry>()
  private queue = new Map<string, { reader: DeviceModelReader; entry: Entry }>()
  private active?: Promise<void>

  set(id: string, models?: string[]) {
    this.queue.delete(id)
    const prior = this.entries.get(id)
    if (models?.length) {
      this.models.set(id, models)
      this.entries.set(id, { identity: prior?.identity ?? '', expires: Date.now() + 600_000 })
    } else {
      this.entries.delete(id)
      this.models.delete(id)
    }
  }

  refresh(readers: Map<string, DeviceModelReader>, stop: AbortSignal): Promise<void> {
    for (const [id, entry] of this.entries) if (entry.identity !== readers.get(id)?.identity) this.set(id)
    for (const [id, reader] of readers) {
      if ((this.entries.get(id)?.expires ?? 0) > Date.now()) continue
      const entry = { identity: reader.identity, expires: Infinity }
      this.entries.set(id, entry)
      this.queue.set(id, { reader, entry })
    }
    if (this.active) return this.active
    const next = async () => {
      while (!stop.aborted && this.queue.size) {
        const [id, { reader, entry }] = this.queue.entries().next().value!
        this.queue.delete(id)
        const models = await reader.read().catch(() => [])
        if (this.entries.get(id) !== entry || stop.aborted) continue
        if (models.length) this.models.set(id, models)
        else this.models.delete(id)
        entry.expires = Date.now() + (models.length ? 600_000 : 60_000)
      }
    }
    this.active = Promise.all([next(), next()]).then(() => {}).finally(() => { this.active = undefined })
    return this.active
  }
}
