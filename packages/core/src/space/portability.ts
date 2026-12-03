import { isUtf8 } from 'node:buffer'
import { openProject } from '../store/project.js'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { SpaceImportConflict, SpaceImportReport } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import type { SpaceExportManifest, MeshonalConfig } from '../types.js'
import { assertNoSymlinks, isEnoent, writeFileAtomic } from '../store/fs-utils.js'
import { withFileLock } from '../store/file-lock.js'
import { assertArtifactPath } from '../store/paths.js'
import { sha256 } from '../util/hash.js'
import { scanSecretLeaks } from '../util/secret-leak.js'

export interface SpacePackBundle {
  manifest: SpaceExportManifest
  /** 相对项目空间根目录的路径 → UTF-8 文件内容。 */
  contents: Record<string, string>
  /** 仅 skill 资源可按原始字节编码；清单长度和哈希始终针对解码后的内容。 */
  binaryPaths?: string[]
}

async function collectFiles(rootDir: string, logicalRoot: string, filter?: (rel: string) => boolean): Promise<Array<{ rel: string; content: Buffer }>> {
  const out: Array<{ rel: string; content: Buffer }> = []
  const walk = async (dir: string) => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (err) { if (isEnoent(err)) return; throw err }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const full = join(dir, e.name)
      const rel = join(logicalRoot, relative(rootDir, full)).replace(/\\/g, '/')
      if (e.isDirectory()) {
        if (rel.includes('/index/') || e.name === 'node_modules') continue
        await walk(full)
      } else if (e.isFile()) {
        if (filter && !filter(rel)) continue
        const text = await readFile(full)
        out.push({ rel, content: text })
      }
    }
  }
  await walk(rootDir)
  return out
}

function sanitizeConfigForExport(config: MeshonalConfig): { sanitized: Record<string, unknown>; redactedSecrets: string[]; pausedOnImport: string[] } {
  const safe = structuredClone(config)
  // 这些字典允许任意格式的内联凭据；不能靠 token 前缀猜测哪个值安全。
  for (const provider of Object.values(safe.providers ?? {})) delete provider.headers
  for (const h of [...safe.harnesses ?? [], ...Object.values(safe.harnessOverrides ?? {})]) delete h.env
  for (const forge of safe.gitForges ?? []) if (forge.env) forge.env = Object.fromEntries(Object.entries(forge.env).filter(([, v]) => /^\$[A-Z_][A-Z0-9_]*$/.test(v)))
  const clone = safe as unknown as Record<string, unknown>
  const redactedSecrets: string[] = []
  const pausedOnImport: string[] = []
  // 剥离本机环境强绑定项：成员列表、本地仓库绝对路径
  delete clone.members
  if (Array.isArray(clone.repos)) {
    clone.repos = (clone.repos as Array<Record<string, unknown>>).map(({ path: _p, ...rest }) => ({ ...rest, path: '.' }))
  }
  if (Array.isArray(clone.automations)) {
    clone.automations = (clone.automations as Array<Record<string, unknown>>).map((a) => {
      pausedOnImport.push(`automation:${String(a.id ?? '')}`)
      return { ...a, enabled: false }
    })
  }
  if (Array.isArray(clone.gitForges)) {
    clone.gitForges = (clone.gitForges as Array<Record<string, unknown>>).map((g) => {
      pausedOnImport.push(`gitForge:${String(g.id ?? '')}`)
      return { ...g, enabled: false, bindings: [] }
    })
  }
  if (clone.providers && typeof clone.providers === 'object') {
    for (const [id, prov] of Object.entries(clone.providers as Record<string, Record<string, unknown>>)) {
      if (typeof prov.apiKeyEnv === 'string') redactedSecrets.push(`provider:${id}:${prov.apiKeyEnv}`)
    }
  }
  return { sanitized: clone, redactedSecrets, pausedOnImport }
}

/**
 * 导出项目空间运营配置整包（docs/design/41 §3.6）：
 * - 包含 workflows / agents / skills / knowledge kb.json 骨架 / 脱敏 meshonal.config.json；
 * - 强制扫描疑似明文密钥，命中即阻断导出防泄密；
 * - 自动化与外部渠道默认标记为导入后暂停。
 */
export async function exportSpacePack(stores: ProjectStores): Promise<SpacePackBundle> {
  for (const dir of [stores.paths.workflows, stores.paths.agents, stores.paths.skills, stores.paths.knowledge]) {
    if (dir === stores.projectDir) throw new Error('导出目录不能是空间根目录')
    await assertNoSymlinks(stores.projectDir, dir)
  }
  const wfFiles = await collectFiles(stores.paths.workflows, 'workflows', (r) => r.endsWith('.ts') || r.endsWith('.layout.json'))
  const agentFiles = await collectFiles(stores.paths.agents, 'agents', (r) => r.endsWith('.md'))
  const skillFiles = await collectFiles(stores.paths.skills, 'skills')
  const kbFiles = await collectFiles(stores.paths.knowledge, 'knowledge', (r) => r.endsWith('/kb.json'))

  const { sanitized, redactedSecrets, pausedOnImport } = sanitizeConfigForExport(stores.config)
  const configText = `${JSON.stringify(sanitized, null, 2)}\n`

  const contents: Record<string, string> = {}
  const manifestFiles: SpaceExportManifest['files'] = []

  const binaryPaths: string[] = []
  const push = (rel: string, data: Buffer | string, kind: SpaceExportManifest['files'][number]['kind']) => {
    const binary = Buffer.isBuffer(data) && (!isUtf8(data) || data.includes(0))
    if (binary && kind !== 'skill') throw new Error(`仅技能资源支持二进制文件：${rel}`)
    const content = data.toString()
    const leaks = scanSecretLeaks(content)
    if (leaks.length) {
      throw new Error(`空间导出拦截：文件 ${rel} 疑似包含明文敏感凭据（${leaks.map((l) => l.label).join('、')}），请清理后再导出`)
    }
    if (binary) binaryPaths.push(rel)
    contents[rel] = binary ? (data as Buffer).toString('base64') : content
    manifestFiles.push({ path: rel, sha256: sha256(data), bytes: Buffer.byteLength(data), kind })
  }

  for (const f of wfFiles) push(f.rel, f.content, 'workflow')
  for (const f of agentFiles) push(f.rel, f.content, 'agent')
  for (const f of skillFiles) push(f.rel, f.content, 'skill')
  for (const f of kbFiles) push(f.rel, f.content, 'knowledge')
  push('meshonal.config.template.json', configText, 'config')

  return {
    manifest: {
      schema: 'meshonal.space-pack.v1',
      exportedAt: new Date().toISOString(),
      sourceSpaceId: stores.config.space?.id ?? 'default',
      sourceSpaceName: stores.config.project.name,
      files: manifestFiles,
      redactedSecrets,
      pausedOnImport,
    },
    contents, ...(binaryPaths.length ? { binaryPaths } : {}),
  }
}

function importablePath(path: string, kind: string): boolean {
  const parts = path.replace(/^\.meshonal\//, '').split('/')
  if (parts.length < 2 || parts.some(part => part.startsWith('.') || part === 'node_modules')) return false
  if (kind === 'workflow') return parts[0] === 'workflows' && /(?:\.ts|\.layout\.json)$/.test(path)
  if (kind === 'agent') return parts[0] === 'agents' && path.endsWith('.md')
  if (kind === 'skill') return parts[0] === 'skills'
  return kind === 'knowledge' && parts[0] === 'knowledge' && parts.at(-1) === 'kb.json'
}

/**
 * 导入项目空间配置整包：
 * - 校验路径无穿越；
 * - 支持 dryRun 冲突预览与 skip/overwrite 策略；
 * - 导入时二次强制将自动化与外部渠道置为 enabled: false（默认暂停）。
 */
export async function importSpacePack(
  targetProjectDir: string,
  bundle: SpacePackBundle,
  opts: { dryRun?: boolean; strategy?: 'skip' | 'overwrite' } = {},
): Promise<SpaceImportReport> {
  if (bundle.manifest?.schema !== 'meshonal.space-pack.v1') {
    throw new Error(`不支持的空间移植包 schema：${String(bundle.manifest?.schema)}`)
  }
  const root = resolve(targetProjectDir)
  const target = await openProject(root)
  if (target.projectDir !== root) throw new Error('目标不是独立的项目空间')
  const binary = new Set(bundle.binaryPaths ?? [])
  const destinations = new Set<string>()
  const dryRun = opts.dryRun ?? true
  const strategy = opts.strategy ?? 'skip'
  return withFileLock(join(root, '.meshonal', 'space-import'), async () => {
    const conflicts: SpaceImportConflict[] = []
    const pausedAutomations: string[] = []
    const paths = new Set<string>()
    const writes: Array<{ dest: string; content: string | Buffer; previous?: Buffer }> = []
    if (!Array.isArray(bundle.manifest.files)) throw new Error('移植包缺少文件清单')
    for (const entry of bundle.manifest.files) {
      const path = assertArtifactPath(entry.path)
      if (isAbsolute(path) || paths.has(path)) throw new Error(`非法或重复导入路径：${path}`)
      paths.add(path)
      if (entry.kind === 'config' ? path !== 'meshonal.config.template.json' : !importablePath(path, entry.kind)) {
        throw new Error(`移植包文件类型或路径不合法：${path}`)
      }
      const content = Object.hasOwn(bundle.contents, path) ? bundle.contents[path] : undefined
      if (typeof content !== 'string') throw new Error(`移植包缺少文件内容：${path}`)
      const bytes = binary.has(path) ? Buffer.from(content, 'base64') : Buffer.from(content)
      if (binary.has(path) && (entry.kind !== 'skill' || bytes.toString('base64') !== content)) throw new Error(`非法二进制条目：${path}`)
      const [dir, ...parts] = path.replace(/^\.meshonal\//, '').split('/')
      const base = entry.kind === 'config' ? root : target.paths[dir as 'skills' | 'workflows' | 'agents' | 'knowledge']
      if (entry.kind !== 'config' && base === root) throw new Error('目标目录不能是空间根目录')
      const dest = entry.kind === 'config' ? join(root, path) : resolve(base, ...parts)
      await assertNoSymlinks(root, dest)
      if (destinations.has(dest)) throw new Error(`重复导入目标：${path}`)
      destinations.add(dest)
      if (sha256(bytes) !== entry.sha256 || bytes.length !== entry.bytes) throw new Error(`移植包内容与清单不匹配：${path}`)
      if (scanSecretLeaks(bytes.toString()).length) throw new Error(`拒绝导入含明文凭据的文件：${path}`)
      const existing = await stat(dest).catch((error: unknown) => { if (!isEnoent(error)) throw error; return undefined })
      if (existing && !existing.isFile()) throw new Error(`导入目标不是普通文件：${path}`)
      const action: SpaceImportConflict['action'] = existing ? strategy : 'add'
      conflicts.push({ path, action, ...(existing ? { reason: '目标文件已存在' } : {}) })
      let finalContent: string | Buffer = binary.has(path) ? bytes : content
      if (entry.kind === 'config') {
        const parsed = JSON.parse(content) as Record<string, unknown>
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('移植包配置必须是对象')
        if (Array.isArray(parsed.automations)) {
          parsed.automations = (parsed.automations as Array<Record<string, unknown>>).map((a) => {
            pausedAutomations.push(String(a.id ?? 'unnamed'))
            return { ...a, enabled: false }
          })
        }
        if (Array.isArray(parsed.gitForges)) parsed.gitForges = (parsed.gitForges as Array<Record<string, unknown>>).map(g => ({ ...g, enabled: false }))
        finalContent = `${JSON.stringify(parsed, null, 2)}\n`
      }
      if (!dryRun && action !== 'skip') writes.push({ dest, content: finalContent, previous: existing ? await readFile(dest) : undefined })
    }
    const selected = [...destinations].sort()
    for (const [index, path] of selected.entries()) {
      if (selected.some((parent, i) => i < index && path.startsWith(`${parent}/`))) throw new Error(`移植包文件与目录路径冲突：${path}`)
    }
    const applied: typeof writes = []
    try {
      for (const entry of writes) {
        await assertNoSymlinks(root, entry.dest)
        await writeFileAtomic(entry.dest, entry.content)
        applied.push(entry)
      }
    } catch (error) {
      const rollbackErrors: unknown[] = []
      for (const entry of applied.reverse()) {
        try {
          if (entry.previous !== undefined) await writeFileAtomic(entry.dest, entry.previous)
          else await rm(entry.dest)
        } catch (failure) { rollbackErrors.push(failure) }
      }
      if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], '空间导入失败，且未能完整回滚')
      throw error
    }
    return { dryRun, manifest: bundle.manifest, conflicts, applied: applied.length, pausedAutomations }
  })
}
