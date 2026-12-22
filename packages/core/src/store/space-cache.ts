import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readJsonFile, writeFileAtomic } from './fs-utils.js'

interface CacheFile<T> { version: 1; updatedAt: string; entries: Record<string, T> }

/** 空间级、丢了也不要紧的缓存：进程内一份 Map，落在 .meshonal/cache 下。没有或读坏了就重建（缺省从空的开始），写不进去不影响执行。 */
export function spaceCache<T>(name: string, rebuild: (meshonalDir: string) => Promise<Map<string, T>> = async () => new Map()) {
  const spaces = new Map<string, Promise<Map<string, T>>>()
  const read = (meshonalDir: string): Promise<Map<string, T>> => {
    const root = resolve(meshonalDir)
    let entries = spaces.get(root)
    if (!entries) {
      entries = readJsonFile<CacheFile<T>>(join(root, 'cache', name)).catch(() => undefined)
        .then(data => data ? new Map(Object.entries(data.entries)) : rebuild(root)).catch(() => new Map<string, T>())
      spaces.set(root, entries)
    }
    return entries
  }
  const save = async (meshonalDir: string): Promise<void> => {
    const root = resolve(meshonalDir)
    const payload: CacheFile<T> = { version: 1, updatedAt: new Date().toISOString(), entries: Object.fromEntries(await read(root)) }
    try {
      await mkdir(join(root, 'cache'), { recursive: true })
      await writeFileAtomic(join(root, 'cache', name), JSON.stringify(payload, null, 2))
    } catch { /* 缓存写不进去不能让节点失败 */ }
  }
  return { read, save }
}
