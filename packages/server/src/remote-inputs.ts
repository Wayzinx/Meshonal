import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertArtifactPath, assertNoSymlinks, sha256, type ProjectStores } from '@meshonal/core'
import { TEAM_INPUTS_BYTES, type TeamJobFile } from './team-hub.js'

export async function collectRemoteInputs(stores: ProjectStores, env?: Record<string, string>): Promise<TeamJobFile[] | undefined> {
  if (!env?.MESHONAL_INPUTS) return undefined
  const refs: unknown = JSON.parse(env.MESHONAL_INPUTS)
  if (!Array.isArray(refs)) throw new Error('远端输入清单格式不正确')
  const snapshot = env.MESHONAL_INPUT_SNAPSHOT
  if (snapshot) {
    const parts = assertArtifactPath(snapshot).split('/')
    if (parts.length !== 3 || parts[0] !== 'snapshots' || parts[1] !== env.MESHONAL_RUN_ID) throw new Error('远端评审快照不属于本次运行')
  }
  const files: TeamJobFile[] = []
  let size = 0
  for (const ref of refs) {
    if (!ref || typeof ref.path !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256)) throw new Error('远端输入缺少冻结版本或摘要，请重新派发节点')
    const path = assertArtifactPath(ref.path)
    let bytes: Buffer | undefined
    if (snapshot) {
      const file = join(stores.meshonalDir, snapshot, 'files', path)
      await assertNoSymlinks(stores.meshonalDir, file)
      bytes = await readFile(file)
    } else {
      if (!env.MESHONAL_REQ || !Number.isSafeInteger(ref.version) || ref.version < 1) throw new Error(`远端输入未绑定版本：${path}`)
      bytes = await stores.workspaces.readArtifact({ workspace: env.MESHONAL_REQ, path, version: ref.version })
    }
    if (!bytes || sha256(bytes) !== ref.sha256) throw new Error(`远端冻结输入缺失或校验失败：${path}`)
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error(`远端输入不支持二进制文件：${path}`)
    size += bytes.length
    if (size > TEAM_INPUTS_BYTES) throw new Error(`远端冻结输入超过 ${TEAM_INPUTS_BYTES / 1024} KiB：${path}；请缩小节点输入范围或改用本地执行`)
    files.push({ path, content: bytes.toString('utf8') })
  }
  return files.length ? files : undefined
}
