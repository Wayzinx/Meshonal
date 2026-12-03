import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chainHash, ZERO_HASH } from '../quality/chain.js'
import { appendLine, isEnoent } from '../store/fs-utils.js'
import { withFileLock } from '../store/file-lock.js'
import { sha256 } from '../util/hash.js'

export interface EgressReceipt {
  seq: number
  ts: string
  sink: string
  host: string
  method: string
  /** 仅记录发送字节的 SHA-256，绝不存明文载荷；子进程自有发送为 null。 */
  payloadSha256: string | null
  runId?: string
  nodeId?: string
  prevHash: string
  hash: string
}

export function egressLedgerFile(meshonalDir: string): string {
  return join(meshonalDir, 'security', 'egress.jsonl')
}

function hashFields(entry: Omit<EgressReceipt, 'hash'>): Record<string, unknown> {
  return {
    seq: entry.seq,
    ts: entry.ts,
    sink: entry.sink,
    host: entry.host,
    method: entry.method,
    payloadSha256: entry.payloadSha256,
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
    ...(entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {}),
  }
}

export async function readEgressLedger(meshonalDir: string): Promise<EgressReceipt[]> {
  try {
    const raw = await readFile(egressLedgerFile(meshonalDir), 'utf8')
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as EgressReceipt)
  } catch (err) {
    if (isEnoent(err)) return []
    throw err
  }
}

/**
 * 在发往本机之外的受管请求执行前追加哈希链外发回执（docs/design/39 §3.5）。
 * failClosed=true 时若写入失败抛出错误阻断发送；否则返回 undefined 供调用方告警后继续。
 */
export async function recordEgressReceipt(
  meshonalDir: string,
  input: { sink: string; urlOrHost: string; method: string; payload?: string | Buffer | null; runId?: string; nodeId?: string; failClosed?: boolean },
): Promise<EgressReceipt | undefined> {
  const file = egressLedgerFile(meshonalDir)
  let host = input.urlOrHost
  try { host = new URL(input.urlOrHost).host || input.urlOrHost } catch {}
  const payloadSha256 = input.payload === undefined || input.payload === null ? null : sha256(input.payload)

  try {
    await mkdir(join(meshonalDir, 'security'), { recursive: true })
    return await withFileLock(file, async () => {
      const existing = await readEgressLedger(meshonalDir)
      const prev = existing.at(-1)
      const seq = (prev?.seq ?? 0) + 1
      const prevHash = prev?.hash ?? ZERO_HASH
      const base: Omit<EgressReceipt, 'hash'> = {
        seq,
        ts: new Date().toISOString(),
        sink: input.sink,
        host,
        method: input.method.toUpperCase(),
        payloadSha256,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        prevHash,
      }
      const receipt: EgressReceipt = { ...base, hash: chainHash({ ...base, hash: '' }, hashFields(base)) }
      await appendLine(file, JSON.stringify(receipt))
      return receipt
    })
  } catch (err) {
    if (input.failClosed) throw new Error(`外发回执账本写入失败（fail-closed 已拒发）：${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

export async function verifyEgressLedger(meshonalDir: string): Promise<{ ok: boolean; count: number; brokenAt?: number; reason?: string }> {
  let rows: EgressReceipt[]
  try {
    rows = await readEgressLedger(meshonalDir)
  } catch (err) {
    return { ok: false, count: 0, brokenAt: 1, reason: `无法解析账本：${err instanceof Error ? err.message : String(err)}` }
  }
  let prevHash = ZERO_HASH
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const expectedSeq = i + 1
    if (row.seq !== expectedSeq) return { ok: false, count: rows.length, brokenAt: expectedSeq, reason: `序号断层：期望 ${expectedSeq}，实际 ${row.seq}` }
    if (row.prevHash !== prevHash) return { ok: false, count: rows.length, brokenAt: row.seq, reason: 'prevHash 与前一条不匹配' }
    const expectedHash = chainHash(row, hashFields(row))
    if (row.hash !== expectedHash) return { ok: false, count: rows.length, brokenAt: row.seq, reason: 'hash 校验失败，记录可能被篡改' }
    prevHash = row.hash
  }
  return { ok: true, count: rows.length }
}
