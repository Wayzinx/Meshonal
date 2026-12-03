import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

export interface LinkBundleMeta {
  buildId: string
  sha256: string
  bytes: number
}

export interface LinkBundleAsset extends LinkBundleMeta {
  content: Buffer
}

export type LinkBundleProvider = () => Promise<LinkBundleAsset | undefined>

export function createLinkBundleProvider(webDir: string | undefined): LinkBundleProvider {
  let cached: { stamp: string; asset: LinkBundleAsset } | undefined
  return async () => {
    if (!webDir) return undefined
    const file = join(webDir, 'downloads', 'meshonal-link.mjs')
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(file)
      if (!info.isFile()) return undefined
    } catch {
      return undefined
    }
    const stamp = `${info.size}:${Math.floor(info.mtimeMs)}`
    if (cached?.stamp === stamp) return cached.asset
    const content = await readFile(file)
    const sha256 = createHash('sha256').update(content).digest('hex')
    let buildId = sha256.slice(0, 16)
    try {
      const metaRaw = JSON.parse(await readFile(join(webDir, 'downloads', 'meshonal-link.meta.json'), 'utf8')) as { buildId?: unknown; sha256?: unknown }
      if (typeof metaRaw.buildId === 'string' && /^[A-Za-z0-9._-]{4,64}$/.test(metaRaw.buildId) && metaRaw.sha256 === sha256) {
        buildId = metaRaw.buildId
      }
    } catch {
      // meta 文件不存在时按内容 SHA-256 前 16 位兜底，兼容手工构建产物
    }
    const asset: LinkBundleAsset = { buildId, sha256, bytes: content.length, content }
    cached = { stamp, asset }
    return asset
  }
}
