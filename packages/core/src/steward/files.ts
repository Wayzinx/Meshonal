import { open, readdir } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { assertNoSymlinks, isEnoent } from '../store/fs-utils.js'
import { writableProjectFile } from '../commands/crud-commands.js'
import { sha256 } from '../util/hash.js'
import { StewardError } from './contracts.js'

const MAX_READ_BYTES = 65536
const MAX_SLICED_READ_BYTES = 512 * 1024

function isSensitiveEntry(name: string): boolean {
  const lower = name.toLowerCase()
  return ['.meshonal', '.git', '.steward'].includes(lower) || lower.startsWith('.env') || /\.secret/i.test(name)
}

export function sliceTextLines(
  text: string,
  startLine?: number,
  endLine?: number,
  maxChars = 16 * 1024,
): { content: string; startLine: number; endLine: number; totalLines: number; truncated: boolean } {
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    throw new StewardError(400, 'endLine 不能小于 startLine')
  }
  const lines = text.split('\n')
  const totalLines = lines.length
  const from = Math.max(1, startLine ?? 1)
  if (from > totalLines) {
    return { content: '', startLine: from, endLine: totalLines, totalLines, truncated: false }
  }
  const to = Math.max(from, Math.min(totalLines, endLine ?? totalLines))
  const taken: string[] = []
  let size = 0
  let lineClipped = false
  for (let index = from - 1; index < to; index++) {
    const line = lines[index]!
    const nextSize = taken.length ? size + 1 + line.length : line.length
    if (nextSize > maxChars) {
      if (!taken.length) {
        taken.push(line.slice(0, maxChars))
        lineClipped = true
      }
      break
    }
    taken.push(line)
    size = nextSize
  }
  const actualEnd = from + Math.max(0, taken.length - 1)
  return {
    content: taken.join('\n'),
    startLine: from,
    endLine: actualEnd,
    totalLines,
    truncated: lineClipped || actualEnd < totalLines,
  }
}

/** 空间内相对路径落在需求目录下时，拆出需求 ID 和需求内路径。 */
export function requirementFile(root: string, requirementsDir: string, file: string): { id: string; path: string } | undefined {
  const dir = relative(root, requirementsDir).split(sep).join('/')
  if (!dir || dir.startsWith('..') || !file.startsWith(`${dir}/`)) return undefined
  const [id, ...rest] = file.slice(dir.length + 1).split('/')
  return id && rest.length ? { id, path: rest.join('/') } : undefined
}

export async function stewardFile(root: string, file: string, write = false): Promise<string> {
  if (
    !file ||
    file.includes('\\') ||
    file.startsWith('/') ||
    file
      .split('/')
      .some(
        (p) =>
          p === '..' ||
          p === '.' ||
          ['.meshonal', '.git', '.steward'].includes(p.toLowerCase()) ||
          p.toLowerCase().startsWith('.env'),
      ) ||
    /\.secret/i.test(file)
  ) {
    throw new StewardError(400, '文件路径不允许，请选择空间内的非敏感文件')
  }
  if (write && !writableProjectFile(file)) {
    if (/^workflows\/[^/]+\.workflow\.ts$/.test(file))
      throw new StewardError(400, 'workflow 源码不能当文件写：新建用 command workflow.create（可带 edits 一次建好节点），修改已有的用 kind=workflow')
    throw new StewardError(400, '文件不可写，请选择角色、技能、知识文档或 workflow 布局')
  }
  const target = resolve(root, file)
  await assertNoSymlinks(root, target)
  return target
}
export async function readStewardFile(root: string, file: string): Promise<string | undefined> {
  const target = await stewardFile(root, file)
  let handle
  try {
    handle = await open(target, 'r')
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
  try {
    const info = await handle.stat()
    if (info.isDirectory()) throw new StewardError(400, '该路径是目录而不是文件，请传入具体文件路径')
    if (!info.isFile() || info.size > MAX_READ_BYTES)
      throw new StewardError(400, '只支持读取不超过 64KB 的普通文本文件，请缩小文件')
    const buffer = Buffer.alloc(MAX_READ_BYTES + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > MAX_READ_BYTES) throw new StewardError(400, '文件超过 64KB，请缩小文件')
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

export type StewardPathRead =
  | { kind: 'directory'; entries: string[]; truncated: boolean }
  | { kind: 'file'; content: string; hash: string; totalLines: number; startLine?: number; endLine?: number; truncated?: boolean }

export async function readStewardPath(
  root: string,
  file: string,
  range?: { startLine?: number; endLine?: number },
): Promise<StewardPathRead | undefined> {
  const target = await stewardFile(root, file)
  let handle
  try {
    handle = await open(target, 'r')
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
  try {
    const info = await handle.stat()
    if (info.isDirectory()) {
      const dirents = await readdir(target, { withFileTypes: true })
      const visible = dirents
        .filter((entry) => !entry.isSymbolicLink() && !isSensitiveEntry(entry.name))
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .sort()
      return { kind: 'directory', entries: visible.slice(0, 100), truncated: visible.length > 100 }
    }
    const sliced = range?.startLine !== undefined || range?.endLine !== undefined
    const maxBytes = sliced ? MAX_SLICED_READ_BYTES : MAX_READ_BYTES
    if (!info.isFile()) throw new StewardError(400, '只支持读取普通文本文件或目录')
    if (info.size > maxBytes) {
      throw new StewardError(
        400,
        sliced ? '文件超过 512KB，超出分段读取上限' : '文件超过 64KB，请传 startLine 与 endLine 分段读取',
      )
    }
    if (range?.startLine !== undefined && range?.endLine !== undefined && range.endLine < range.startLine) {
      throw new StewardError(400, 'endLine 不能小于 startLine')
    }
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes) + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > maxBytes) {
      throw new StewardError(
        400,
        sliced ? '文件超过 512KB，超出分段读取上限' : '文件超过 64KB，请传 startLine 与 endLine 分段读取',
      )
    }
    const raw = buffer.subarray(0, bytesRead).toString('utf8')
    const hash = sha256(raw)
    if (!sliced) return { kind: 'file', content: raw, hash, totalLines: raw.split('\n').length }
    const window = sliceTextLines(raw, range.startLine, range.endLine)
    return { kind: 'file', ...window, hash }
  } finally {
    await handle.close()
  }
}
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        /^(?:secret|password|api.?key|authorization|credential|connection(?:string)?|dsn)$|(?<!s)token$/i.test(
          key,
        )
          ? '***'
          : redactSecrets(child),
      ]),
    )
  if (typeof value === 'string' && /(?:secret:|\$\{env:|:\/\/[^/\s]+:[^/\s]+@)/.test(value))
    return '***'
  return value
}
