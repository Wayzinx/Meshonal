import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { NodeState } from '../types.js'
import { failureCode, inputIdentity, recordFailure, scopesOverlap } from './fingerprint.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
it('指纹按输入版本与 HEAD 区分，输入顺序不影响身份，重复计数持久可序列化', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-fingerprint-')); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init'); git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.test')
  await writeFile(join(root, 'file'), 'v1'); git('add', '.'); git('commit', '-m', 'v1')
  const ns: NodeState = { id: 'a', attempts: 1, outputs: [], status: 'failed', inputs: [
    { workspace: 'req', path: 'b', version: 1 }, { workspace: 'req', path: 'a', version: 1 },
  ], worktree: { repo: 'repo', path: root, branch: 'main', base: 'HEAD' } }
  const identity = await inputIdentity(ns)
  ns.inputs!.reverse()
  expect(await inputIdentity(ns)).toBe(identity)
  await recordFailure(ns, 'error', 'TC-1', '2026-01-01T00:00:00Z')
  expect((await recordFailure(ns, 'error', 'TC-1', '2026-01-01T00:01:00Z')).count).toBe(2)
  ns.inputs![0]!.version = 2
  expect((await recordFailure(ns, 'error', 'TC-1', '2026-01-01T00:02:00Z')).count).toBe(1)
  await writeFile(join(root, 'file'), 'v2'); git('commit', '-am', 'v2')
  expect((await recordFailure(ns, 'error', 'TC-1', '2026-01-01T00:03:00Z')).count).toBe(1)
  expect(JSON.parse(JSON.stringify(ns.failures))).toHaveLength(3)
})
it('通用 error 按归一化错误特征区分，不同失败不碰撞，同类失败忽略请求 ID 与时间戳仍合并', async () => {
  const ns: NodeState = { id: 'retest', attempts: 1, outputs: [], status: 'failed', inputs: [{ workspace: 'req', path: 'a', version: 1 }] }
  const f1 = await recordFailure(ns, 'error', undefined, '2026-12-03T11:01:20Z',
    'codex 服务暂不可用：unexpected status 503 Service Unavailable, request id: dc0295c8-d4b5-4b3f-9930-be6624be110a\n处理建议：稍后重试')
  const f2 = await recordFailure(ns, 'error', undefined, '2026-12-04T06:24:07Z',
    'Worktree path is outside managed run/node directories')
  expect(f1.fingerprint).not.toBe(f2.fingerprint)
  expect(f1.count).toBe(1)
  expect(f2.count).toBe(1)
  const f3 = await recordFailure(ns, 'error', undefined, '2026-12-04T06:25:00Z',
    'codex 服务暂不可用：unexpected status 503 Service Unavailable, request id: 8ab431b3-bb80-4056-83ff-f4bbbfc7056f\n处理建议：稍后重试')
  expect(f3.fingerprint).toBe(f1.fingerprint)
  expect(f3.count).toBe(2)
  const g1 = await recordFailure(ns, 'error', undefined, '2026-12-04T07:00:00Z',
    'Failed at 2026-12-04T07:00:00Z for 8ab431b3-bb80-4056-83ff-f4bbbfc7056f after 1500ms')
  const g2 = await recordFailure(ns, 'error', undefined, '2026-12-04T07:05:00Z',
    'Failed at 2026-12-04T07:05:00Z for dc0295c8-d4b5-4b3f-9930-be6624be110a after 2400ms')
  expect(g2.fingerprint).toBe(g1.fingerprint)
  expect(g2.count).toBe(2)
})

it('失败分类与 glob 静态前缀相交', () => {
  expect(failureCode(new Error('命令退出码 9：失败'))).toBe('exit:9')
  expect(failureCode(new DOMException('expired', 'TimeoutError'))).toBe('timeout')
  expect(failureCode(new Error('写权限越界'))).toBe('guard')
  expect(scopesOverlap(['src/foo*.ts'], ['src/foobar.ts'])).toBe(true)
  expect(scopesOverlap(['src/**'], ['src/a/**'])).toBe(true)
  expect(scopesOverlap(['src/a/**'], ['src/b/**'])).toBe(false)
})
