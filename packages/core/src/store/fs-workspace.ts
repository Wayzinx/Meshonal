import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import type { ChatStore, ProjectStores, WorkspaceStore } from '../interfaces.js'
import type { Actor, ArtifactComment, ArtifactRecord, ArtifactRef, ArtifactVersion, Requirement } from '../types.js'
import { sha256 } from '../util/hash.js'
import { listFiles } from '../util/glob.js'
import { nextRequirementId } from '../util/ids.js'
import { extractTraceIds } from '../util/trace-ids.js'
import { appendLine, assertNoSymlinks, fileExists, isEnoent, readFileIfExists, readJsonFile, readJsonLines, toJsonText, writeFileAtomic } from './fs-utils.js'
import { FsChatStore } from './fs-chat.js'
import { withFileLock } from './file-lock.js'
import type { AttentionItem } from '../interfaces.js'
import { withLock } from './locks.js'
import {
  assertArtifactPath,
  assertRequirementId,
  objectsDir,
  workspacesDir,
} from './paths.js'

type WriteArtifactInput = Parameters<WorkspaceStore['writeArtifact']>[0]
type WithdrawArtifactInput = Pick<WriteArtifactInput, 'ref' | 'author' | 'producedBy' | 'derivedFrom'> & { reason: string; onlyIfMissing?: boolean }
export interface SetArtifactFinalInput {
  workspace: string
  path: string
  /** 要标记为最终版的版本号；传 null 表示取消最终版标记。 */
  version: number | null
  /** 槽位（同槽位互斥；缺省使用产物 kind）。 */
  slot?: string
  actor: Actor
  reason?: string
}
export interface SetArtifactFinalResult {
  record: ArtifactRecord
  demoted: Array<{ path: string; previousVersion: number }>
}
type AddCommentInput = Parameters<WorkspaceStore['addComment']>[1]
type CreateRequirementInput = Parameters<WorkspaceStore['createRequirement']>[0] & Pick<Requirement, 'description' | 'members' | 'dueAt'>

/** 存放区根目录下的元数据文件：不参与产物扫描，也不允许写成产物。 */
const META_FILES = new Set(['requirement.json', 'manifest.json', 'comments.jsonl'])

interface Manifest {
  artifacts: ArtifactRecord[]
}

const MEDIA_TYPES: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
}

function mediaTypeFor(artifactPath: string): string {
  return MEDIA_TYPES[path.extname(artifactPath).toLowerCase()] ?? 'application/octet-stream'
}

/** 含 NUL 字节的按二进制处理，不做追溯 ID 抽取。 */
function traceIdsOf(content: Buffer): string[] {
  if (content.includes(0)) return []
  return extractTraceIds(content.toString('utf8'))
}

export class FsWorkspaceStore implements WorkspaceStore {
  constructor(private readonly meshonalDir: string, private readonly root = workspacesDir(meshonalDir), private readonly chat: ChatStore = new FsChatStore(meshonalDir)) {}

  private metadata(id: string, name: string): string { return path.join(this.dir(id), name) }

  async listRequirements(): Promise<Requirement[]> {
    const root = this.root
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (err) {
      if (isEnoent(err)) return []
      throw err
    }
    const requirements: Requirement[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const requirement = await this.readRequirement(path.join(root, entry.name, 'requirement.json'))
      if (requirement) requirements.push(requirement)
    }
    return requirements.sort((a, b) => a.id.localeCompare(b.id))
  }

  async getRequirement(id: string): Promise<Requirement | undefined> {
    return this.readRequirement(this.metadata(id, 'requirement.json'))
  }

  async createRequirement(input: CreateRequirementInput): Promise<Requirement> {
    const root = this.root
    return withLock(root, async () => {
      const existing = await this.listRequirements()
      const id = input.id !== undefined ? assertRequirementId(input.id) : nextRequirementId(existing.map((r) => r.id))
      const file = this.metadata(id, 'requirement.json')
      if (await fileExists(file)) throw new Error(`需求已存在：${id}`)
      const now = new Date().toISOString()
      const requirement: Requirement = {
        id,
        title: input.title,
        status: 'draft',
        links: input.links ?? [],
        createdAt: now,
        updatedAt: now,
      }
      for (const key of ['owner', 'description', 'members', 'dueAt'] as const) if (input[key] !== undefined) Object.assign(requirement, { [key]: input[key] })
      await mkdir(this.dir(id), { recursive: true })
      await writeFileAtomic(file, toJsonText(requirement))
      if (!(await fileExists(this.metadata(id, 'manifest.json')))) {
        await writeFileAtomic(this.metadata(id, 'manifest.json'), toJsonText({ artifacts: [] }))
      }
      await this.chat.ensureRoom(id, { title: input.title, members: [
        ...(input.owner ? [{ id: input.owner, kind: 'human' as const, name: input.owner }] : []),
        { id: 'lead', kind: 'lead', name: 'Lead' },
      ] })
      await this.chat.post(id, { author: { type: 'system', id: 'engine' }, kind: 'system', text: '需求已创建' })
      return requirement
    })
  }

  async updateRequirement(
    id: string,
    patch: Partial<Omit<Requirement, 'id' | 'createdAt'>>,
  ): Promise<Requirement> {
    const rid = assertRequirementId(id)
    const file = this.metadata(rid, 'requirement.json')
    return withLock(file, async () => {
      const current = await this.readRequirement(file)
      if (!current) throw new Error(`需求不存在：${rid}`)
      const next: Requirement = {
        ...current,
        ...patch,
        id: current.id,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
      }
      await writeFileAtomic(file, toJsonText(next))
      return next
    })
  }

  async deleteRequirement(id: string): Promise<void> {
    const dir = this.dir(id)
    await assertNoSymlinks(this.root, dir)
    const chatDir = path.join(this.meshonalDir, 'chat', assertRequirementId(id))
    await assertNoSymlinks(this.meshonalDir, chatDir)
    const attention = path.join(this.meshonalDir, 'attention.jsonl')
    await assertNoSymlinks(this.meshonalDir, attention)
    await withFileLock(attention, async () => {
      const items = await readJsonLines<AttentionItem>(attention)
      await writeFileAtomic(attention, items.filter((item) => item.requirementId !== id).map((item) => JSON.stringify(item) + '\n').join(''))
    })
    await rm(chatDir, { recursive: true, force: true })
    await rm(dir, { recursive: true, force: true })
  }

  dir(id: string): string {
    return path.resolve(this.root, assertRequirementId(id))
  }

  async listArtifacts(id: string, includeWithdrawn = false): Promise<ArtifactRecord[]> {
    const manifest = await this.readManifest(id)
    return manifest.artifacts.filter(record => includeWithdrawn || record.versions.at(-1)?.sha256 !== '')
      .sort((a, b) => a.path.localeCompare(b.path))
  }

  async readArtifact(ref: ArtifactRef): Promise<Buffer | undefined> {
    const id = assertRequirementId(ref.workspace)
    const artifactPath = assertArtifactPath(ref.path)
    await assertNoSymlinks(this.root, path.join(this.dir(id), artifactPath))
    const manifest = await this.readManifest(id)
    const record = manifest.artifacts.find((r) => r.path === artifactPath)
    if (record) {
      const version =
        ref.version === undefined ? record.versions.at(-1) : record.versions.find((v) => v.version === ref.version)
      if (!version || version.sha256 === '') return undefined
      const objectFile = path.join(objectsDir(this.meshonalDir), version.sha256)
      await assertNoSymlinks(this.meshonalDir, objectFile)
      const object = await readFileIfExists(objectFile)
      if (object === undefined) throw new Error(`产物对象缺失：${version.sha256}（${artifactPath} v${version.version}）`)
      return object
    }
    // 没登记过的文件也允许读：人刚放进存放区的物料还没经过引擎
    return ref.version === undefined ? readFileIfExists(path.join(this.dir(id), artifactPath)) : undefined
  }

  async writeArtifact(input: WriteArtifactInput): Promise<ArtifactRef & { version: number }> {
    const id = assertRequirementId(input.ref.workspace)
    const artifactPath = assertArtifactPath(input.ref.path)
    if (input.author.type === 'human' && !input.reason?.trim()) {
      throw new Error(`人工修改必须写 reason：${artifactPath}`)
    }
    const content = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content, 'utf8')
    const sha = sha256(content)
    const dir = this.dir(id)
    return withLock(dir, async () => {
      await assertNoSymlinks(this.root, path.join(dir, artifactPath))
      const manifest = await this.readManifest(id)
      const record = manifest.artifacts.find((r) => r.path === artifactPath)
      const latest = record?.versions.at(-1)
      if (record && latest && latest.sha256 === sha) {
        await writeFileAtomic(path.join(dir, artifactPath), content)
        return { workspace: id, path: artifactPath, version: latest.version }
      }
      const version: ArtifactVersion = {
        version: (latest?.version ?? 0) + 1,
        sha256: sha,
        size: content.byteLength,
        createdAt: new Date().toISOString(),
        author: input.author,
        reason: input.reason,
        derivedFrom: input.derivedFrom ?? [],
        producedBy: input.producedBy,
      }
      const traceIds = traceIdsOf(content)
      if (record) {
        record.kind = input.kind
        record.mediaType = mediaTypeFor(artifactPath)
        record.traceIds = traceIds
        if (input.title !== undefined) record.title = input.title
        if (input.tags !== undefined) {
          const nextTags = input.tags.filter((tag) => tag !== 'final')
          record.tags = record.final ? ['final', ...nextTags] : nextTags
        }
        record.versions.push(version)
      } else {
        manifest.artifacts.push({
          path: artifactPath,
          kind: input.kind,
          title: input.title,
          mediaType: mediaTypeFor(artifactPath),
          tags: input.tags ?? [],
          traceIds,
          versions: [version],
        })
      }
      const objectFile = path.join(objectsDir(this.meshonalDir), sha)
      await assertNoSymlinks(this.meshonalDir, objectFile)
      if (!(await fileExists(objectFile))) await writeFileAtomic(objectFile, content)
      await writeFileAtomic(path.join(dir, artifactPath), content)
      // manifest 最后写：它是这次版本的提交点，崩在中途只会留下无害的孤儿对象
      await writeFileAtomic(this.metadata(id, 'manifest.json'), toJsonText(manifest))
      return { workspace: id, path: artifactPath, version: version.version }
    })
  }

  async withdrawArtifact(input: WithdrawArtifactInput): Promise<ArtifactRef & { version: number } | undefined> {
    const id = assertRequirementId(input.ref.workspace)
    const artifactPath = assertArtifactPath(input.ref.path)
    if (!input.reason.trim()) throw new Error(`撤回产物必须写 reason：${artifactPath}`)
    const dir = this.dir(id)
    return withLock(dir, async () => {
      const file = path.join(dir, artifactPath)
      await assertNoSymlinks(this.root, file)
      const manifest = await this.readManifest(id)
      const record = manifest.artifacts.find(record => record.path === artifactPath)
      if (!record) throw new Error(`产物不存在：${id}/${artifactPath}`)
      if (input.onlyIfMissing && await fileExists(file)) return undefined
      const latest = record.versions.at(-1)!
      if (latest.sha256 === '') return { workspace: id, path: artifactPath, version: latest.version }
      // 空哈希表示无当前内容的撤回版本，不指向对象；真正的空文件仍有 SHA-256。
      const version: ArtifactVersion = { version: latest.version + 1, sha256: '', size: 0, createdAt: new Date().toISOString(),
        author: input.author, reason: input.reason, producedBy: input.producedBy, derivedFrom: input.derivedFrom ?? [] }
      record.versions.push(version)
      if (record.final) {
        delete record.final
        record.tags = record.tags.filter((tag) => tag !== 'final')
      }
      await rm(file, { force: true })
      await writeFileAtomic(this.metadata(id, 'manifest.json'), toJsonText(manifest))
      return { workspace: id, path: artifactPath, version: version.version }
    })
  }

  /** 将某产物的指定版本设为（或取消）最终版；同一槽位下只保留唯一一份最终版。 */
  async setArtifactFinal(input: SetArtifactFinalInput): Promise<SetArtifactFinalResult> {
    const id = assertRequirementId(input.workspace)
    const artifactPath = assertArtifactPath(input.path)
    const dir = this.dir(id)
    return withLock(dir, async () => {
      const manifest = await this.readManifest(id)
      const record = manifest.artifacts.find((item) => item.path === artifactPath)
      if (!record) throw new Error(`产物不存在：${id}/${artifactPath}`)
      const demoted: Array<{ path: string; previousVersion: number }> = []
      if (input.version === null) {
        delete record.final
        record.tags = record.tags.filter((tag) => tag !== 'final')
      } else {
        if (!Number.isSafeInteger(input.version) || input.version < 1) throw new Error(`最终版版本号不合法：${input.version}`)
        const target = record.versions.find((item) => item.version === input.version)
        if (!target || target.sha256 === '') throw new Error(`产物版本不存在或已撤回：${artifactPath} v${input.version}`)
        const slot = input.slot?.trim() || record.kind
        for (const other of manifest.artifacts) {
          if (other.path === artifactPath || !other.final) continue
          if ((other.final.slot ?? other.kind) === slot) {
            demoted.push({ path: other.path, previousVersion: other.final.version })
            delete other.final
            other.tags = other.tags.filter((tag) => tag !== 'final')
          }
        }
        record.final = {
          version: input.version,
          slot,
          markedAt: new Date().toISOString(),
          markedBy: input.actor,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        }
        if (!record.tags.includes('final')) record.tags = ['final', ...record.tags]
      }
      await writeFileAtomic(this.metadata(id, 'manifest.json'), toJsonText(manifest))
      return { record: structuredClone(record), demoted }
    })
  }

  async detectUntracked(id: string): Promise<Array<{ path: string; sha256: string }>> {
    const rid = assertRequirementId(id)
    const dir = this.dir(rid)
    const manifest = await this.readManifest(rid)
    const tracked = new Map(manifest.artifacts.map((r) => [r.path, r.versions.at(-1)?.sha256 ?? '']))
    const untracked: Array<{ path: string; sha256: string }> = []
    if (!(await fileExists(dir))) return untracked
    for (const rel of await listFiles(dir, ['**'], { ignore: [] })) {
      if (META_FILES.has(rel.toLowerCase())) continue
      await assertNoSymlinks(this.root, path.join(dir, rel))
      const buf = await readFileIfExists(path.join(dir, rel))
      if (buf === undefined) continue
      const sha = sha256(buf)
      if (tracked.get(rel) !== sha) untracked.push({ path: rel, sha256: sha })
    }
    return untracked
  }

  async listComments(id: string, artifactPath?: string): Promise<ArtifactComment[]> {
    const rid = assertRequirementId(id)
    if (artifactPath !== undefined) assertArtifactPath(artifactPath)
    const comments = await readJsonLines<ArtifactComment>(this.metadata(rid, 'comments.jsonl'))
    return artifactPath === undefined ? comments : comments.filter((c) => c.path === artifactPath)
  }

  async addComment(id: string, comment: AddCommentInput): Promise<ArtifactComment> {
    const rid = assertRequirementId(id)
    assertArtifactPath(comment.path)
    if (!Number.isInteger(comment.version) || comment.version < 1) {
      throw new Error(`评论的产物版本不合法：${comment.version}`)
    }
    const created: ArtifactComment = { ...comment, id: randomUUID(), createdAt: new Date().toISOString() }
    const file = this.metadata(rid, 'comments.jsonl')
    await withLock(file, async () => {
      await appendLine(file, JSON.stringify(created))
    })
    return created
  }

  private async readRequirement(file: string): Promise<Requirement | undefined> {
    const requirement = await readJsonFile<Requirement>(file)
    if (requirement === undefined) return undefined
    if (!requirement || typeof requirement.id !== 'string' || typeof requirement.title !== 'string') {
      throw new Error(`requirement.json 结构不合法：${file}`)
    }
    return requirement
  }

  private async readManifest(id: string): Promise<Manifest> {
    const file = this.metadata(id, 'manifest.json')
    await assertNoSymlinks(this.root, file)
    const manifest = await readJsonFile<Manifest>(file)
    if (manifest === undefined) return { artifacts: [] }
    if (!manifest || !Array.isArray(manifest.artifacts)) throw new Error(`manifest.json 结构不合法：${file}`)
    return manifest
  }
}

export function withdrawArtifact(stores: ProjectStores, input: WithdrawArtifactInput): Promise<ArtifactRef & { version: number } | undefined> {
  return new FsWorkspaceStore(stores.meshonalDir, stores.paths.requirements, stores.chat).withdrawArtifact(input)
}

export function listArtifactHistory(stores: ProjectStores, id: string): Promise<ArtifactRecord[]> {
  return new FsWorkspaceStore(stores.meshonalDir, stores.paths.requirements, stores.chat).listArtifacts(id, true)
}

export function setArtifactFinal(stores: ProjectStores, input: SetArtifactFinalInput): Promise<SetArtifactFinalResult> {
  return new FsWorkspaceStore(stores.meshonalDir, stores.paths.requirements, stores.chat).setArtifactFinal(input)
}
