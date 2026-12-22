import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { listFiles, matchGlob } from '../util/glob.js'
import { sha256 } from '../util/hash.js'
import type { ArtifactRecord } from '../types.js'
import { assertNoSymlinks, atomicTarget, isEnoent, readJsonFile } from '../store/fs-utils.js'
import { withLock } from '../store/locks.js'
import { runHead } from '../store/run-heads.js'

type Scope = { profile: string[]; node?: string[]; worktrees?: string[] }
type CachedHash = { stamp: string; hash: string }
type SystemChange = { before?: Map<string, string>; after?: Map<string, string>; done: Promise<void> }
/** settled：开窗时已经跑完的运行，这个窗口从头到尾都不看它们的工作树。只有执行窗口有。 */
type Window = { scope: Scope; start: number; end: number; uncertain?: boolean; system?: boolean; change?: SystemChange; settled?: string[] }

export interface GuardResult {
  /** 可能是这次执行写的越界改动。 */
  paths: string[]
  /** 执行期间变了，但能确定不是它写的：人在界面上保存的，或者当时没有工具在跑。 */
  foreign?: string[]
  action: 'flagged'
  /** paths 里有的说不清是谁写的。 */
  ambiguous: boolean
}
/** 能确定这些时刻都没有工具在跑（见 tool-spans.ts）；执行器不报工具起止时不传。 */
export type IdleAt = (times: number[]) => boolean
export type FinishGuard = (idleAt?: IdleAt) => Promise<GuardResult>

const guards = new Map<string, Set<WeakRef<WriteGuard>>>()
// 按目录在进程内共享：每次新开运行都会新建守卫，各记各的等于每次都把几万个文件从头读一遍
const worktreeCaches = new Map<string, Map<string, CachedHash>>()
function worktreeCache(root: string): Map<string, CachedHash> {
  root = resolve(root)
  let cache = worktreeCaches.get(root)
  if (!cache) worktreeCaches.set(root, cache = new Map())
  return cache
}
const collected = new FinalizationRegistry<{ root: string; ref: WeakRef<WriteGuard> }>(({ root, ref }) => {
  const entries = guards.get(root)
  entries?.delete(ref)
  if (!entries?.size) guards.delete(root)
})

// 同根的受控写入串行记账，避免交叠窗口把另一笔写入算进自己的哈希变化。
export function systemWrite<T>(root: string, paths: string[], fn: () => Promise<T>): Promise<T> {
  root = resolve(root)
  return withLock(join(root, '.meshonal/system-write'), async () => {
    const live: WriteGuard[] = []
    const entries = guards.get(root)
    for (const ref of entries ?? []) {
      const guard = ref.deref()
      if (guard) live.push(guard)
      else entries!.delete(ref)
    }
    if (!entries?.size) guards.delete(root)
    if (!live.length) return fn()
    let finish!: () => void
    const change: SystemChange = { done: new Promise<void>(resolve => { finish = resolve }) }
    const unwatched = WriteGuard.unwatched(live)
    const scan = async () => {
      const files = await listFiles(root, paths, { ignore: ['**/.git', '**/node_modules', '.meshonal/runs', '.meshonal/objects', '.meshonal/repos', '.meshonal/quarantine',
        ...unwatched!.map(run => `.meshonal/worktrees/${run}`)] })
      const hashes = new Map<string, string>()
      await Promise.all(files.map(async file => {
        try { hashes.set(file, file.startsWith('.meshonal/worktrees/')
          ? await worktreeHash(root, file)
          : sha256(await readFile(join(root, file)))) } catch (error) { if (!isEnoent(error)) throw error }
      }))
      return hashes
    }
    const run = async (index: number): Promise<T> => {
      if (index < live.length) return live[index]!.system(paths, () => run(index + 1), false, change)
      // 开窗和这里用同一把锁：现在没有执行窗口，写完之前也不会有，前后哈希没人要看
      if (!unwatched) return fn()
      change.before = await scan()
      try { return await fn() } finally { change.after = await scan() }
    }
    try { return await run(0) } finally { finish() }
  })
}
// 快照可能正好看到平台登记产物时还没改名的临时文件，按它要写的那个文件判
const allowed = (scope: Scope, path: string) => {
  const names = [path, atomicTarget(path)]
  const covers = (patterns: string[]) => patterns.some((pattern) => names.some((name) => matchGlob(pattern, name)))
  return covers(scope.profile) && (scope.node === undefined || covers(scope.node))
}

function metadata(file: string, requirements: string): boolean {
  const relative = file.startsWith(`${requirements}/`) ? file.slice(requirements.length + 1) : ''
  if (/^[^/]+\/(manifest\.json|requirement\.json|comments\.jsonl)(?:\.[\da-f]+\.tmp|\.lock)?$/.test(relative)) return true
  // 质量日志、缓存、渠道投递、目标驱动与 RSI 运行态同属平台元数据；实时同步不归因给正在执行的模型。候选包和快照不豁免。
  return /^\.meshonal\/quality\/(?:log\.jsonl|anchor\.json|cursors\.json|views\/[^/]+\.json|eval-mutations|defect-projections)(?:\.[\da-f]+\.tmp|\.lock)?$/.test(file) ||
    // space-steward：总管的会话、提案、撤销记录和动态；steward：只有一个空间时个人管家的同一套；workflow-revisions：流程源码版本快照。
    // 节点执行期间人、管家或并行 serve 进程同步上述平台元数据属常态，不能算到 agent 头上。
    /^\.meshonal\/(runs|objects|chat|cache|channels|goals|rsi|space-steward|steward|workflow-revisions)\//.test(file) ||
    /^\.meshonal\/budgets\/ledger\.json(?:\.[\da-f]+\.tmp)?$/.test(file) ||
    /^\.meshonal\/(?:agent-edit|automations\/start|system-write)\.lock$/.test(file) ||
    /^\.meshonal\/attention(?:\.jsonl|-checks\.json)(?:\.[\da-f]+\.tmp|\.lock)?$/.test(file) ||
    // 空间审计日志：serve 里配置、经验、知识库、命令等几十处都会追加，带哈希链，篡改由 verify 发现
    /^\.meshonal\/space-events\.jsonl(?:\.[\da-f]+\.tmp|\.lock)?$/.test(file) ||
    /^\.meshonal\/workspaces\/[^/]+\/(manifest\.json|requirement\.json|comments\.jsonl)(?:\.[\da-f]+\.tmp)?$/.test(file)
}

/**
 * 已成功或已取消的运行不会再有节点在它的工作树里干活，不必每一轮都把几万个文件核对一遍。
 * 失败的还能续跑，没有状态记录的说不清来历，照看。
 */
async function settledRuns(root: string): Promise<string[]> {
  const settled: string[] = []
  await Promise.all((await worktreeRuns(root)).map(async (run) => {
    const status = (await runHead(join(root, '.meshonal/runs', run)).catch(() => undefined))?.status
    if (status === 'succeeded' || status === 'cancelled') settled.push(run)
  }))
  return settled
}

async function worktreeRuns(root: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, '.meshonal/worktrees'), { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch (error) { if (isEnoent(error)) return []; throw error }
}

async function worktreeHash(root: string, file: string): Promise<string> {
  const cache = worktreeCache(root)
  // ctime 也参与，避免回填 mtime 后漏报；系统窗口复用同一缓存，不重复读取未变内容。
  const info = await stat(join(root, file), { bigint: true })
  const stamp = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  const previous = cache.get(file)
  const hash = previous?.stamp === stamp ? previous.hash : sha256(await readFile(join(root, file)))
  cache.set(file, { stamp, hash })
  return hash
}

async function snapshot(root: string, requirements: string, settled: string[]): Promise<Map<string, string>> {
  const files = await listFiles(root, ['**'], { ignore: ['**/.git', '**/node_modules', '.meshonal/runs', '.meshonal/objects', '.meshonal/worktrees', '.meshonal/repos', '.meshonal/quarantine'] })
  const worktrees: string[] = []
  for (const run of await worktreeRuns(root)) {
    if (settled.includes(run)) continue
    try {
      for (const path of await listFiles(join(root, '.meshonal/worktrees', run), ['**'], { ignore: ['**/.git', '**/node_modules'] })) worktrees.push(`.meshonal/worktrees/${run}/${path}`)
    } catch (error) { if (!isEnoent(error)) throw error }
  }
  const map = new Map<string, string>()
  await Promise.all(files.filter((file) => !metadata(file, requirements)).map(async (file) => {
    try { map.set(file, sha256(await readFile(join(root, file)))) } catch (error) { if (!isEnoent(error)) throw error }
  }))
  for (const file of worktrees) {
    try { map.set(file, await worktreeHash(root, file)) } catch (error) { if (!isEnoent(error)) throw error }
  }
  const cache = worktreeCaches.get(resolve(root))
  for (const file of cache?.keys() ?? []) if (!map.has(file)) cache!.delete(file)
  if (!cache?.size) worktreeCaches.delete(resolve(root))
  return map
}

async function humanVersions(root: string, requirements: string): Promise<Map<string, string>> {
  const versions = new Map<string, string>()
  const manifests = await listFiles(root, [`${requirements}/*/manifest.json`], { ignore: ['**/.git', '**/node_modules', '.meshonal/runs', '.meshonal/objects', '.meshonal/worktrees', '.meshonal/repos', '.meshonal/quarantine'] })
  for (const file of manifests) {
    const manifest = await readJsonFile<{ artifacts: ArtifactRecord[] }>(join(root, file))
    for (const artifact of manifest?.artifacts ?? []) {
      const human = artifact.versions.filter((version) => version.author.type === 'human').at(-1)
      if (human) versions.set(`${dirname(file)}/${artifact.path}`, `${human.version}:${human.sha256}`)
    }
  }
  return versions
}

export class WriteGuard {
  private clock = 0
  private readonly windows: Window[] = []
  private readonly outputWindows: Array<{ workspace: string; outputs: string[]; start: number; end: number }> = []
  constructor(private readonly root: string, private readonly requirements = '.meshonal/workspaces') {
    const key = resolve(root), ref = new WeakRef(this)
    const entries = guards.get(key) ?? new Set<WeakRef<WriteGuard>>()
    entries.add(ref)
    guards.set(key, entries)
    collected.register(this, { root: key, ref })
  }

  /** 所有正在执行的窗口都不看的运行；没有正在执行的窗口时返回 undefined。 */
  static unwatched(live: WriteGuard[]): string[] | undefined {
    const open = live.flatMap((guard) => guard.windows.filter((window) => window.settled && window.end === Infinity).map((window) => window.settled!))
    return open.length ? open.reduce((common, settled) => common.filter((run) => settled.includes(run))) : undefined
  }

  async system<T>(paths: string[], fn: () => Promise<T>, uncertain = false, change?: SystemChange): Promise<T> {
    const window: Window = { scope: { profile: paths }, start: ++this.clock, end: Infinity, uncertain, system: true, change }
    this.windows.push(window)
    try { return await fn() } finally { this.close(window) }
  }

  private close(window: Window): void {
    window.end = ++this.clock
    this.prune()
  }

  private prune(): void {
    const earliest = Math.min(...this.windows.filter((item) => item.end === Infinity).map((item) => item.start), ...this.outputWindows.filter((item) => item.end === Infinity).map((item) => item.start))
    for (let index = this.windows.length - 1; index >= 0; index--) {
      if (this.windows[index]!.end < earliest) this.windows.splice(index, 1)
    }
    for (let index = this.outputWindows.length - 1; index >= 0; index--) {
      if (this.outputWindows[index]!.end < earliest) this.outputWindows.splice(index, 1)
    }
  }

  async watchOutputs(workspace: string, outputs: string[], quarantine?: string): Promise<() => Promise<Array<{ path: string; sha256: string }>>> {
    const window = { workspace, outputs, start: ++this.clock, end: Infinity }
    this.outputWindows.push(window)
    let finish: () => Promise<Array<{ path: string; sha256: string }>>
    try {
      const humans = await humanVersions(this.root, this.requirements)
      finish = await watchOutputs(workspace, outputs, quarantine, async (path) => {
        if (this.outputWindows.some((peer) => peer !== window && peer.workspace === workspace && peer.end >= window.start &&
          peer.outputs.some((pattern) => matchGlob(pattern, path)))) return true
        const file = relative(this.root, join(workspace, path))
        if (this.windows.some((peer) => peer.system && peer.end >= window.start && allowed(peer.scope, file))) return true
        const latest = await humanVersions(this.root, this.requirements)
        return latest.has(file) && latest.get(file) !== humans.get(file)
      })
    } catch (error) { this.outputWindows.splice(this.outputWindows.indexOf(window), 1); throw error }
    return async () => {
      try { return await finish() } finally {
        window.end = ++this.clock
        this.prune()
      }
    }
  }

  async begin(scope: Scope): Promise<FinishGuard> {
    const settled: string[] = []
    const window: Window = { scope, start: 0, end: Infinity, settled }
    // 初始快照与系统写共用同一把根锁：快照期间不会有受控写入插进来，后续受控窗口的 before/after 才能和这份基线一致。
    // 不走这把锁的并发窗口可能在快照期间收尾，所以先开窗再拍：否则它写到一半的样子会被当成基线，再算到这个窗口头上。
    const { before, humans } = await withLock(join(this.root, '.meshonal/system-write'), async () => {
      window.start = ++this.clock
      this.windows.push(window)
      try {
        settled.push(...await settledRuns(this.root))
        const [baseline, versions] = await Promise.all([snapshot(this.root, this.requirements, settled), humanVersions(this.root, this.requirements)])
        return { before: baseline, humans: versions }
      } catch (error) { this.close(window); throw error }
    })
    return async (idleAt) => withLock(join(this.root, '.meshonal/system-write'), async () => {
      try {
        await Promise.all(this.windows.filter(w => w.change && w.end === Infinity).map(w => w.change!.done))
        const [after, latestHumans] = await Promise.all([snapshot(this.root, this.requirements, settled), humanVersions(this.root, this.requirements)])
        const peers = this.windows.filter((w) => w.end >= window.start)
        const controlled = peers.filter(peer => peer.change?.before && peer.change.after)
        const candidates = new Set([...before.keys(), ...after.keys(), ...controlled.flatMap(peer => [...peer.change!.before!.keys(), ...peer.change!.after!.keys()])])
        const changed = [...candidates].filter(file => {
          // 受控窗口也会记下元数据文件、别的窗口还在看的工作树；快照不含它们，不能拿来比
          if (metadata(file, this.requirements) || settled.some(run => file.startsWith(`.meshonal/worktrees/${run}/`))) return false
          if (peers.some(peer => !peer.change && (file.startsWith('.meshonal/worktrees/') && !peer.system
            ? peer.scope.worktrees?.some(path => file.startsWith(`${path}/`))
            : allowed(peer.scope, file)))) return false
          let expected = before.get(file)
          for (const peer of controlled) {
            if (!allowed(peer.scope, file)) continue
            // 只扣除受控窗口的状态变化；窗口之前或之后的 agent 改动仍需报告。
            if (peer.start >= window.start && expected !== peer.change!.before!.get(file)) return true
            expected = peer.change!.after!.get(file)
          }
          return expected !== after.get(file)
        })
        const byHuman = (file: string) => latestHumans.has(file) && latestHumans.get(file) !== humans.get(file)
        const paths: string[] = [], foreign: string[] = []
        for (const file of changed) {
          // 磁盘上的正是人刚保存的那一版；内容又变了的，看改动时刻
          const saved = byHuman(file) && latestHumans.get(file)!.endsWith(`:${after.get(file)}`)
          ;(saved || await changedWhileIdle(join(this.root, file), idleAt) ? foreign : paths).push(file)
        }
        // 只标记不还原：文件快照证明不了是谁写的，写回旧内容会盖掉人工、暂存或并发的改动。
        return { paths, ...(foreign.length ? { foreign } : {}), action: 'flagged',
          ambiguous: paths.length > 0 && (peers.some((peer) => peer !== window && peer.uncertain) || paths.some(byHuman)) }
      } finally { this.close(window) }
    })
  }
}

/** 最后一次改动时没有工具在跑。文件已删除时没有改动时刻可查，不排除。 */
async function changedWhileIdle(file: string, idleAt?: IdleAt): Promise<boolean> {
  if (!idleAt) return false
  try {
    const info = await stat(file)
    // ctime 改不了，mtime 能被 cp -p、touch 改写：任一个落在工具调用期间都算 agent 的
    return idleAt([info.mtimeMs, info.ctimeMs])
  } catch (error) { if (isEnoent(error)) return false; throw error }
}

// 只检查本次执行期间变化的业务文件，不能把原有草稿或存储元数据当作新产物。
async function watchOutputs(workspace: string, outputs: string[], quarantine?: string, exclude: (path: string) => Promise<boolean> = async () => false): Promise<() => Promise<Array<{ path: string; sha256: string }>>> {
  const scan = async () => {
    const files = await listFiles(workspace, ['**'], { ignore: [] })
    const contents = new Map<string, { hash: string; bytes?: Buffer }>()
    for (const path of files) {
      if (/^(manifest\.json|requirement\.json|comments\.jsonl)(?:$|\.)/.test(path) || atomicTarget(path) !== path) continue
      await assertNoSymlinks(workspace, join(workspace, path))
      try {
        const bytes = await readFile(join(workspace, path))
        contents.set(path, { hash: sha256(bytes), ...(quarantine ? { bytes } : {}) })
      } catch (error) { if (!isEnoent(error)) throw error }
    }
    return contents
  }
  const before = await scan()
  return async () => {
    const after = await scan()
    const changed: Array<{ path: string; sha256: string }> = []
    for (const [path, content] of after) {
      if (before.get(path)?.hash === content.hash || outputs.some((pattern) => matchGlob(pattern, path)) || await exclude(path)) continue
      changed.push({ path, sha256: content.hash })
      if (quarantine) {
        const target = join(quarantine, path)
        await assertNoSymlinks(quarantine, target)
        await mkdir(dirname(target), { recursive: true })
        await rename(join(workspace, path), target)
        const previous = before.get(path)
        if (previous?.bytes) await writeFile(join(workspace, path), previous.bytes)
      }
    }
    return changed
  }
}
