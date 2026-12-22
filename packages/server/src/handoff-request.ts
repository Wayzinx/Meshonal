import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertNoSymlinks, sha256, writeFileAtomic } from '@meshonal/core'
import { HttpError } from './http.js'
import { spaceLock } from './space-lock.js'

type Receipt = { id: string; createdAt?: string; runId?: string; messageId?: string; startFailed?: boolean }
interface RecordFile { fingerprint: string; receipt?: Receipt }

/** 只为显式交接去重。执行前落盘，崩溃时保留待核对状态，不猜测远端操作是否已经发生。 */
export async function handoffRequest<T>(
  root: string, actor: string, kind: 'thread' | 'requirement', key: string | string[] | undefined,
  input: object, create: () => Promise<T>, receipt: (result: T) => Receipt, restore: (saved: Receipt) => Promise<T>,
): Promise<T> {
  if (key === undefined) return create()
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(key)) throw new HttpError(400, '交接请求编号无效')
  const path = join(root, 'handoff-requests', sha256(JSON.stringify([actor, kind, key])) + '.json')
  const fingerprint = sha256(JSON.stringify(input))
  await assertNoSymlinks(root, path)
  return spaceLock(path, async () => {
    const raw = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (raw !== undefined) {
      const saved: RecordFile = JSON.parse(raw)
      if (saved.fingerprint !== fingerprint) throw new HttpError(409, '该交接请求已提交其他内容，请核对历史记录')
      if (!saved.receipt) throw new HttpError(409, '尚未确认上一次交接结果，请先核对会话或需求列表，避免重复执行')
      return restore(saved.receipt)
    }
    await writeFileAtomic(path, JSON.stringify({ fingerprint }))
    const result = await create()
    await writeFileAtomic(path, JSON.stringify({ fingerprint, receipt: receipt(result) }))
    return result
  })
}
