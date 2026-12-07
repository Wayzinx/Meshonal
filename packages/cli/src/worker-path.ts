import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'
import { agentSearchPath } from '@meshonal/core/agent-setup'

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export async function resolveTrustedPathDirs(cwd: string, insideFn = inside, extra: readonly string[] = []): Promise<string[]> {
  const dirs = await Promise.all(agentSearchPath().split(delimiter).filter(isAbsolute).map(p => realpath(p).catch(() => undefined)))
  return [...new Set(dirs.filter((p): p is string => p !== undefined && !insideFn(cwd, p) && !extra.some(dir => insideFn(dir, p))))]
}

export async function locateTrustedBinary(dirs: string[], cwd: string, name: string, extra: readonly string[] = []): Promise<string | undefined> {
  if (!isAbsolute(name) && name.includes('/')) return undefined
  for (const candidate of isAbsolute(name) ? [name] : dirs.map(dir => join(dir, name))) {
    const file = await realpath(candidate).catch(() => undefined)
    if (!file || inside(cwd, file) || extra.some(dir => inside(dir, file))) continue
    const info = await stat(file).catch(() => undefined)
    if (info?.isFile() && await access(file, constants.X_OK).then(() => true, () => false)) return file
  }
  return undefined
}
