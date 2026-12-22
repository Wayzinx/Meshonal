import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { RunState } from '../types.js'
import { isEnoent, readJsonFile } from './fs-utils.js'
import { runsDir } from './paths.js'
import { applyInvalidations, invalidationsFile, readInvalidations } from './run-invalidations.js'

/** 运行状态去掉节点明细：只关心"有哪些运行、跑没跑完"的地方用它，不必把几 MB 的状态反复读进来。 */
export type RunHead = Readonly<Omit<RunState, 'nodes' | 'expansions' | 'args'> & {
  /** 各节点执行次数之和：终态相同但又跑过一次时，靠它看得出来。 */
  attempts: number
}>

const heads = new Map<string, { stamp: string; head: RunHead }>()

async function fileStamp(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file, { bigint: true })
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

/** 一个运行目录的概要；文件没变就不重新解析。 */
export async function runHead(dir: string): Promise<RunHead | undefined> {
  const file = path.join(dir, 'state.json')
  // 先取签名再读内容：读的途中又被改写时，下次签名对不上会重读
  const [state, invalidations] = await Promise.all([fileStamp(file), fileStamp(invalidationsFile(dir))])
  if (!state) { heads.delete(dir); return undefined }
  const stamp = `${state}|${invalidations ?? ''}`
  const known = heads.get(dir)
  if (known?.stamp === stamp) return known.head
  const full = await readJsonFile<RunState>(file)
  if (!full) return undefined
  applyInvalidations(full, await readInvalidations(dir))
  const { nodes, expansions: _expansions, args: _args, ...rest } = full
  const head: RunHead = { ...rest, attempts: Object.values(nodes).reduce((sum, node) => sum + node.attempts, 0) }
  heads.set(dir, { stamp, head })
  return head
}

/** 空间里全部运行的概要，按开始时间排序。 */
export async function runHeads(meshonalDir: string): Promise<RunHead[]> {
  const root = runsDir(meshonalDir)
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  const found = await Promise.all(entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => runHead(path.join(root, entry.name))))
  return found.filter((head): head is RunHead => head !== undefined)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId))
}
