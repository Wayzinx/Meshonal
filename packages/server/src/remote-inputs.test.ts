import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject, sha256 } from '@meshonal/core'
import { afterEach, expect, it } from 'vitest'
import { collectRemoteInputs } from './remote-inputs.js'
import { TEAM_INPUTS_BYTES } from './team-hub.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-remote-inputs-')); roots.push(dir)
  return initProject(dir)
}

it('远端引用缺版本、缺内容、哈希不符、超限均不交出残缺的一组文件', async () => {
  const stores = await fixture()
  const { id: workspace } = await stores.workspaces.createRequirement({ title: '输入' })
  async function input(path: string, content: string) {
    const ref = await stores.workspaces.writeArtifact({ ref: { workspace, path }, kind: 'input', content, author: { type: 'system', id: 'test' } })
    return { path, version: ref.version, sha256: sha256(content) }
  }
  const a = await input('a', 'a'), b = await input('b', 'b'.repeat(TEAM_INPUTS_BYTES))
  const get = (...refs: unknown[]) => collectRemoteInputs(stores, { MESHONAL_REQ: workspace, MESHONAL_INPUTS: JSON.stringify(refs) })
  await expect(get('a')).rejects.toThrow('缺少冻结版本')
  await expect(get({ ...a, version: 2 })).rejects.toThrow('缺失或校验失败')
  await expect(get({ ...a, sha256: b.sha256 })).rejects.toThrow('缺失或校验失败')
  await expect(get(a, b)).rejects.toThrow('超过 256 KiB：b')
})

it('远端独立评审只从本运行的冻结快照取文件，并检查快照摘要', async () => {
  const stores = await fixture()
  const env = { MESHONAL_RUN_ID: 'r1', MESHONAL_INPUT_SNAPSHOT: 'snapshots/r1/check', MESHONAL_INPUTS: JSON.stringify([{ path: 'target/a', sha256: sha256('frozen') }]) }
  const dir = join(stores.meshonalDir, env.MESHONAL_INPUT_SNAPSHOT, 'files/target')
  await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'a'), 'frozen')
  await expect(collectRemoteInputs(stores, env)).resolves.toEqual([{ path: 'target/a', content: 'frozen' }])
  await expect(collectRemoteInputs(stores, { ...env, MESHONAL_RUN_ID: 'r2' })).rejects.toThrow('不属于本次运行')
  await writeFile(join(dir, 'a'), 'draft')
  await expect(collectRemoteInputs(stores, env)).rejects.toThrow('校验失败')
})
