import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WorkspaceStore } from '../interfaces.js'
import type { ArtifactRef, ContextItem, InputSpec } from '../types.js'
import { assertNoSymlinks } from '../store/fs-utils.js'
import { assertArtifactPath, runDir } from '../store/paths.js'
import { sha256 } from '../util/hash.js'
import { decideInputs, inputLabel, type InputDecision, type PromptInput } from './context-inputs.js'

export async function assembleInputs(store: WorkspaceStore, workspace: string, refs: ArtifactRef[], specs: InputSpec[], limits: Parameters<typeof decideInputs>[2]) {
  const records = new Map((refs.length ? await store.listArtifacts(workspace) : []).map(record => [record.path, record]))
  const frozen: Array<{ input: PromptInput; bytes: Buffer }> = []
  const files: Array<{ path: string; version: number; sha256: string }> = []
  for (const ref of refs) {
    const path = assertArtifactPath(ref.path)
    const record = records.get(path)
    const version = record?.versions.find(v => v.version === ref.version)
    if (ref.workspace !== workspace || !version?.sha256) throw new Error(`输入没有可读取的冻结版本：${path} v${ref.version}`)
    const bytes = await store.readArtifact(ref)
    if (!bytes || sha256(bytes) !== version.sha256) throw new Error(`冻结输入缺失或校验失败：${path} v${ref.version}`)
    files.push({ path, version: version.version, sha256: version.sha256 })
    const final = record?.final?.version === version.version ? record.final : undefined
    frozen.push({ input: { path, version: version.version, text: bytes.toString(), isFinal: Boolean(final), finalSlot: final?.slot }, bytes })
  }
  const items: ContextItem[] = [], inline: string[] = [], index: InputDecision[] = []
  const inlinePaths: string[] = []
  const frozenFiles: Array<{ path: string; label: string; bytes: Buffer }> = []
  const deferred: Array<{ path: string; bytes: Buffer }> = []
  for (const [position, placement] of decideInputs(frozen.map(({ input }) => input), specs, limits).entries()) {
    const { input, tokens, inline: included, reason } = placement
    const { path, version, isFinal } = input
    const label = `${path}（${inputLabel(input)}）`
    const file = { path, label: inputLabel(input), bytes: frozen[position]!.bytes }
    frozenFiles.push(file)
    items.push({ id: `artifact-${position}`, source: 'artifact', title: isFinal ? `${path}（最终版 v${version}）` : path,
      ref: path, tokens, included, ...(reason ? { reason } : {}) })
    if (included) {
      inline.push(`${label}全文：\n${input.text}`)
      inlinePaths.push(path)
    } else {
      deferred.push(file)
      index.push(placement)
    }
  }
  return { items, inline, inlinePaths, index, files, deferred, frozenFiles, hasFinal: frozen.some(({ input }) => input.isFinal) }
}

// 独立目录避免并发节点、重试和后来的草稿改写同一份输入；不把整个对象库存挂给执行器。
export async function stageInputs(meshonalDir: string, runId: string, inputs: Array<{ path: string; bytes: Buffer }>): Promise<string> {
  const parent = join(runDir(meshonalDir, runId), 'context', 'frozen-inputs')
  await assertNoSymlinks(meshonalDir, parent)
  await mkdir(parent, { recursive: true })
  const dir = await mkdtemp(join(parent, 'set-'))
  for (const { path, bytes } of inputs) {
    const file = join(dir, assertArtifactPath(path))
    await assertNoSymlinks(meshonalDir, file)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, bytes, { flag: 'wx', mode: 0o444 })
  }
  return dir
}
