import { constants } from 'node:fs'
import { access, lstat, opendir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { sha256, type DeviceDir } from '@meshonal/core'
import { HttpError, text } from './http.js'

const unsafe = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u
const maxEntries = 512

export function expandHome(path: string): string {
  return path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function visible(path: string) {
  return !unsafe.test(path) && path.trim() === path && !path.split(sep).some(part => part.startsWith('.'))
}

function folderError(error: unknown): never {
  if (error instanceof HttpError) throw error
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new HttpError(400, '找不到这个文件夹，请检查路径。')
  throw new HttpError(403, '无法读取这个文件夹，请检查本机的访问权限。')
}

async function resolveFolder(raw: unknown) {
  const value = text(raw, 'path').trim()
  const input = expandHome(value)
  if (!isAbsolute(input) || !visible(value) || value.length > 1024) {
    throw new HttpError(400, '请输入绝对路径或 ~/ 开头的路径，不支持隐藏目录和 ..。')
  }
  try {
    const home = await realpath(homedir())
    const path = await realpath(input)
    const config = process.env.MESHONAL_WORKER_CODEX_HOME || process.env.CODEX_HOME || join(home, '.codex')
    if (!isAbsolute(config)) throw new HttpError(400, '本机 CODEX_HOME 必须是绝对路径。')
    const codex = await realpath(config).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return resolve(config)
      throw error
    })
    const allowed = (dir: string) => dir === home || (
      visible(dir) && !within(dir, home) && !within(dir, codex) && !within(codex, dir)
    )
    if (!allowed(path)) throw new HttpError(403, '请使用独立的项目目录，不能选择系统根目录、主目录的上级或 Agent 配置目录。')
    if (!(await stat(path)).isDirectory()) throw new HttpError(400, '请选择文件夹，不能选择文件。')
    await access(path, constants.R_OK | constants.X_OK)
    const label = (dir: string) => within(home, dir) ? dir === home ? '~' : `~/${relative(home, dir)}` : dir
    if (label(path).length > 200 || path.length > 1024) throw new HttpError(400, '工作目录路径过长，请选择更短的路径。')
    return { path, home, label, allowed }
  } catch (error) { folderError(error) }
}

// 与 Worker 的 directoryLabel / describe 一致。只有 Worker 上报同一 id 后，客户端才能用它启动任务。
function folderId(path: string) {
  return `d${sha256(path).slice(0, 12)}`
}

export async function browseLocalFolder(raw: unknown) {
  const { path, home, label, allowed } = await resolveFolder(raw)
  const entries: string[] = []
  let visited = 0
  try {
    for await (const item of await opendir(path)) {
      if (++visited > maxEntries) break
      if (item.isDirectory() && visible(item.name) && allowed(join(path, item.name))) entries.push(item.name)
    }
  } catch (error) { folderError(error) }
  const parent = dirname(path)
  let dir: DeviceDir | undefined
  if (path !== home) {
    const marker = await lstat(join(path, '.git')).catch(() => undefined)
    dir = { id: folderId(path), label: label(path), git: !!(marker?.isFile() || marker?.isDirectory()) }
  }
  return {
    path: label(path),
    ...(path !== home && allowed(parent) ? { parent: label(parent) } : {}),
    entries: entries.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })),
    truncated: visited > maxEntries,
    dir,
  }
}

export async function confirmLocalFolder(raw: unknown, id: unknown) {
  const { path, home } = await resolveFolder(raw)
  if (path === home) throw new HttpError(400, '不能授权整个主目录，请选择项目文件夹。')
  if (folderId(path) !== id) throw new HttpError(409, '目录已变化，请重新打开并确认。')
  return path
}
