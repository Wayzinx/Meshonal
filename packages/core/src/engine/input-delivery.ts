import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WorkspaceStore } from '../interfaces.js'
import type { ArtifactRef, ContextItem, InputSpec } from '../types.js'
import { assertNoSymlinks } from '../store/fs-utils.js'
import { assertArtifactPath, runDir } from '../store/paths.js'
import { matchGlob } from '../util/glob.js'
import { sha256 } from '../util/hash.js'
import { estimateTokens } from '../util/tokens.js'

export async function assembleInputs(store: WorkspaceStore, workspace: string, refs: ArtifactRef[], specs: InputSpec[], room: number) {
  const records = new Map((refs.length ? await store.listArtifacts(workspace) : []).map(record => [record.path, record]))
  const items: ContextItem[] = [], inline: string[] = [], index: string[] = []
  const files: Array<{ path: string; version: number; sha256: string }> = []
  const deferred: Array<{ path: string; bytes: Buffer }> = []
  for (const ref of refs) {
    const path = assertArtifactPath(ref.path)
    const record = records.get(path)
    const version = record?.versions.find(v => v.version === ref.version)
    if (ref.workspace !== workspace || !version?.sha256) throw new Error(`输入没有可读取的冻结版本：${path} v${ref.version}`)
    const bytes = await store.readArtifact(ref)
    if (!bytes || sha256(bytes) !== version.sha256) throw new Error(`冻结输入缺失或校验失败：${path} v${ref.version}`)
    files.push({ path, version: version.version, sha256: version.sha256 })
    const final = record?.final?.version === version.version ? record.final : undefined
    const title = final ? `${path}（最终版 v${version.version}）` : path
    const label = final ? `${path}@v${version.version} [最终版${final.slot ? `·${final.slot}` : ''}]` : `${path}@${version.version}`
    const tokens = estimateTokens(bytes)
    const onDemand = specs.some(spec => spec.inline === false && matchGlob(spec.path, path))
    const included = !onDemand && tokens <= room
    items.push({ id: `artifact-${items.length}`, source: 'artifact', title, ref: path, tokens, included,
      ...(!included ? { reason: onDemand ? '声明为按需读取，只给路径' : '超出上下文预算，只给路径' } : {}) })
    if (included) {
      room -= tokens
      inline.push(`${label}：\n${bytes.toString()}`)
    } else {
      deferred.push({ path, bytes })
      index.push(`${label}（约 ${tokens} token）`)
    }
  }
  return { items, inline, index, files, deferred }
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
