import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, ArtifactRecord, ArtifactRef, NodeDef, NodeState, RunState } from '../types.js'
import { assertArtifactPath } from '../store/paths.js'
import { setArtifactFinal, withdrawArtifact } from '../store/fs-workspace.js'
import { assertNoSymlinks, isEnoent } from '../store/fs-utils.js'
import { listFiles, matchGlob } from '../util/glob.js'
import { sha256 } from '../util/hash.js'
import { BlockedError, type Emit } from './harness.js'
import { validateSchema } from './schema.js'

const metadata = new Set(['manifest.json', 'requirement.json', 'comments.jsonl'])

export async function readCurrent(stores: ProjectStores, workspace: string, path: string): Promise<Buffer | undefined> {
  assertArtifactPath(path)
  if (metadata.has(path.split('/')[0]!.toLowerCase())) throw new Error(`不能读取存储元数据：${path}`)
  const file = join(stores.workspaces.dir(workspace), path)
  await assertNoSymlinks(stores.paths.requirements, file)
  try { return await readFile(file) } catch (error) { if (isEnoent(error)) return undefined; throw error }
}

async function files(stores: ProjectStores, requirementId: string): Promise<string[]> {
  return (await listFiles(stores.workspaces.dir(requirementId), ['**'], { ignore: [] }))
    .filter((path) => !metadata.has(path.toLowerCase()) && !/\.[a-f0-9]{16}\.tmp$/.test(path))
}

const GLOB_META = /[*?{[!]/

function validFinalVersion(record: ArtifactRecord | undefined): number | undefined {
  if (!record?.final) return undefined
  const version = record.versions.find((item) => item.version === record.final!.version)
  return version && version.sha256 !== '' ? version.version : undefined
}

function finalSlotOf(record: ArtifactRecord): string {
  return record.final?.slot ?? record.kind
}

export async function resolveInputs(stores: ProjectStores, state: RunState, node: NodeDef, emit: Emit): Promise<ArtifactRef[]> {
  if (!node.inputs?.length) return []
  const available = await files(stores, state.requirementId)
  const records = await stores.workspaces.listArtifacts(state.requirementId)
  const byPath = new Map(records.map((item) => [item.path, item]))
  const refs = new Map<string, ArtifactRef>()

  const resolveFromDiskOrLatest = async (path: string, fallbackKind?: ArtifactRecord['kind']) => {
    if (refs.has(path)) return
    const content = await readCurrent(stores, state.requirementId, path)
    if (!content) throw new BlockedError(`输入已消失：${path}`)
    const record = byPath.get(path)
    const latest = record?.versions.at(-1)
    if (latest?.sha256 === sha256(content)) refs.set(path, { workspace: state.requirementId, path, version: latest.version })
    else {
      const kind = fallbackKind ?? record?.kind ?? 'input'
      const ref = await stores.workspaces.writeArtifact({
        ref: { workspace: state.requirementId, path }, content, kind,
        author: { type: 'system', id: 'engine' }, reason: `冻结 ${node.id} 的输入版本`,
      })
      refs.set(path, ref)
      await emit('artifact.written', { ref, kind, sha256: sha256(content) }, node.id)
    }
  }

  for (const input of node.inputs) {
    const preferFinal = input.preferFinal !== false
    // 1. 按最终版槽位（slot）解析：直接绑定该槽位的最终版文档与版本
    if (input.slot) {
      const finalized = records.filter((record) => {
        const version = validFinalVersion(record)
        if (!version || finalSlotOf(record) !== input.slot) return false
        return !input.path || input.path === '*' || matchGlob(input.path, record.path)
      })
      if (finalized.length) {
        for (const record of finalized) {
          if (!refs.has(record.path)) refs.set(record.path, { workspace: state.requirementId, path: record.path, version: validFinalVersion(record)! })
        }
        continue
      }
      if (input.tag === 'final') {
        if (input.required !== false) throw new BlockedError(`缺少最终版输入（槽位：${input.slot}）`)
        continue
      }
      const fallback = records.filter((record) => record.kind === input.slot && (!input.path || input.path === '*' || matchGlob(input.path, record.path)))
      if (!fallback.length) {
        if (input.required !== false) throw new BlockedError(`缺少必需输入（槽位：${input.slot}）`)
        continue
      }
      for (const record of fallback) await resolveFromDiskOrLatest(record.path, input.kind ?? record.kind)
      continue
    }

    // 2. 显式要求 final 标签：只消费已打最终版 tag 的文档版本
    if (input.tag === 'final') {
      const finalized = records.filter((record) => matchGlob(input.path, record.path) && validFinalVersion(record) !== undefined)
      if (!finalized.length) {
        if (input.required !== false) throw new BlockedError(`缺少已标记最终版的输入：${input.path}`)
        continue
      }
      for (const record of finalized) {
        if (!refs.has(record.path)) refs.set(record.path, { workspace: state.requirementId, path: record.path, version: validFinalVersion(record)! })
      }
      continue
    }

    // 3. 其他自定义标签筛选
    if (input.tag) {
      const tagged = records.filter((record) => matchGlob(input.path, record.path) && record.tags.includes(input.tag!))
      if (!tagged.length) {
        if (input.required !== false) throw new BlockedError(`缺少带标签 ${input.tag} 的输入：${input.path}`)
        continue
      }
      for (const record of tagged) {
        const finalVer = preferFinal ? validFinalVersion(record) : undefined
        if (finalVer !== undefined) {
          if (!refs.has(record.path)) refs.set(record.path, { workspace: state.requirementId, path: record.path, version: finalVer })
        } else {
          await resolveFromDiskOrLatest(record.path, input.kind ?? record.kind)
        }
      }
      continue
    }

    // 4. 标准路径 / glob 解析：若匹配文档已打最终版 tag，默认锁定其最终版版本，且同槽位 glob 去重草稿
    const matchedPaths = [...new Set([
      ...available.filter((path) => matchGlob(input.path, path)),
      ...records.filter((record) => validFinalVersion(record) !== undefined && matchGlob(input.path, record.path)).map((record) => record.path),
    ])]
    if (!matchedPaths.length && input.required !== false) throw new BlockedError(`缺少必需输入：${input.path}`)

    const isGlob = GLOB_META.test(input.path)
    const finalizedSlots = new Set<string>()
    if (preferFinal && isGlob && matchedPaths.length > 1) {
      for (const path of matchedPaths) {
        const record = byPath.get(path)
        if (record && validFinalVersion(record) !== undefined) finalizedSlots.add(finalSlotOf(record))
      }
    }

    for (const path of matchedPaths) {
      if (refs.has(path)) continue
      const record = byPath.get(path)
      const finalVer = preferFinal ? validFinalVersion(record) : undefined
      if (finalVer !== undefined) {
        refs.set(path, { workspace: state.requirementId, path, version: finalVer })
        continue
      }
      // 同一槽位在 glob 下已有最终版文档时，自动跳过未定稿的同槽位草稿，避免下游上下文被草稿污染
      if (preferFinal && isGlob && record && finalizedSlots.has(record.kind)) continue
      await resolveFromDiskOrLatest(path, input.kind)
    }
  }
  return [...refs.values()]
}

export async function collectOutputs(stores: ProjectStores, state: RunState, node: NodeDef, ns: NodeState, actor: Actor, emit: Emit): Promise<void> {
  if (!node.outputs?.length) return
  const available = await files(stores, state.requirementId)
  const collected = new Map<string, ArtifactRef>()
  const records = await stores.workspaces.listArtifacts(state.requirementId)
  for (const record of records) {
    if (available.includes(record.path) || !node.outputs.some(output => matchGlob(output.path, record.path))) continue
    const ref = await withdrawArtifact(stores, { ref: { workspace: state.requirementId, path: record.path }, author: actor,
      reason: '产出节点重跑后文件已不存在', onlyIfMissing: true, derivedFrom: ns.inputs,
      producedBy: { runId: state.runId, nodeId: node.id, invocationId: actor.type === 'agent' ? actor.invocationId : undefined } })
    if (ref) await emit('artifact.written', { ref, kind: record.kind, sha256: '' }, node.id, actor)
  }
  for (const output of node.outputs) {
    const matches = available.filter((path) => matchGlob(output.path, path))
    if (!matches.length && output.required !== false) throw new Error(`缺少必需产物：${output.path}`)
    for (const path of matches) {
      if (collected.has(path)) continue
      const content = await readCurrent(stores, state.requirementId, path)
      if (!content) throw new Error(`产物已消失：${path}`)
      if (path.endsWith('.json') && output.schema) validateSchema(JSON.parse(content.toString()), output.schema)
      const ref = await stores.workspaces.writeArtifact({
        ref: { workspace: state.requirementId, path }, content, kind: output.kind, author: actor,
        reason: node.title, derivedFrom: ns.inputs ?? [], producedBy: { runId: state.runId, nodeId: node.id, invocationId: actor.type === 'agent' ? actor.invocationId : undefined },
      })
      if (output.finalize) {
        const slot = typeof output.finalize === 'string' ? output.finalize : output.kind
        await setArtifactFinal(stores, {
          workspace: state.requirementId,
          path,
          version: ref.version,
          slot,
          actor,
          reason: `节点「${node.title}」产出并自动标记为最终版`,
        })
      }
      collected.set(path, ref)
      await emit('artifact.written', { ref, kind: output.kind, sha256: sha256(content) }, node.id, actor)
    }
  }
  ns.outputs = [...collected.values()]
}
