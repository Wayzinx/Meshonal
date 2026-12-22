import { link, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { storagePath, teamFileLock } from './team-storage.js'

const race = vi.hoisted(() => ({ path: '', hits: 0 }))
vi.mock('node:fs/promises', async (getOriginal) => {
  const fs = await getOriginal<typeof import('node:fs/promises')>()
  return { ...fs, lstat: async (path: string, ...args: []) => {
    // 首次读取属于 assertNoSymlinks，第二次才是锁的普通文件检查。
    if (path === race.path && ++race.hits === 2) {
      return { isFile: () => true, isSymbolicLink: () => false, nlink: 0 }
    }
    return fs.lstat(path, ...args)
  } }
})

it('设备并发轮询时重新确认已释放的锁，仍然拒绝多重链接', async () => {
  const root = storagePath(await mkdtemp(join(tmpdir(), 'meshonal-team-storage-')))
  const file = join(root, 'devices.json')
  const lock = file + '.lock'
  try {
    race.path = lock
    await teamFileLock(file, async () => expect((await lstat(lock)).nlink).toBe(1))
    expect(race.hits).toBeGreaterThanOrEqual(3)
    const other = join(root, 'other')
    await writeFile(other, 'occupied')
    await link(other, lock)
    race.hits = 0
    await expect(teamFileLock(file, async () => {})).rejects.toThrow('Team Hub 锁必须是普通文件')
    expect(race.hits).toBe(3)
    expect((await lstat(lock)).nlink).toBe(2)
  } finally {
    race.path = ''
    await rm(root, { recursive: true, force: true })
  }
})
