import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyLinkSelfUpdate, canSelfUpdateScript, parseLinkUpdateDirective } from './link-update.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('link-update', () => {
  it('校验 SHA-256、通过 node --check 并原子替换且保留备份', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-link-upd-'))
    dirs.push(dir)
    const target = join(dir, 'meshonal-link.mjs')
    await writeFile(target, 'console.log("old")\n', 'utf8')

    const nextSource = Buffer.from('if (process.argv.includes("--help")) console.log("ok")\n', 'utf8')
    const sha256 = createHash('sha256').update(nextSource).digest('hex')

    expect(await canSelfUpdateScript(target, true)).toBe(true)
    const { backupPath } = await applyLinkSelfUpdate({ scriptPath: target, data: nextSource, expectedSha256: sha256 })

    expect(await readFile(target, 'utf8')).toBe(nextSource.toString('utf8'))
    expect(await readFile(backupPath, 'utf8')).toBe('console.log("old")\n')
  })

  it('SHA-256 不匹配或语法损坏时拒绝替换并保持旧文件完好', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-link-upd-'))
    dirs.push(dir)
    const target = join(dir, 'meshonal-link.mjs')
    await writeFile(target, 'console.log("good")\n', 'utf8')

    await expect(applyLinkSelfUpdate({
      scriptPath: target,
      data: Buffer.from('console.log("tampered")\n'),
      expectedSha256: '0'.repeat(64),
    })).rejects.toThrow(/校验失败/)
    expect(await readFile(target, 'utf8')).toBe('console.log("good")\n')

    const broken = Buffer.from('export const = {{{ broken syntax\n', 'utf8')
    const brokenSha = createHash('sha256').update(broken).digest('hex')
    await expect(applyLinkSelfUpdate({
      scriptPath: target,
      data: broken,
      expectedSha256: brokenSha,
    })).rejects.toThrow(/预检或替换失败/)
    expect(await readFile(target, 'utf8')).toBe('console.log("good")\n')
  })

  it('校验升级指令结构', () => {
    expect(parseLinkUpdateDirective({ buildId: 'a1b2c3d4', sha256: 'a'.repeat(64), bytes: 1024 })).toEqual({
      buildId: 'a1b2c3d4',
      sha256: 'a'.repeat(64),
      bytes: 1024,
    })
    expect(parseLinkUpdateDirective({ buildId: 'bad', sha256: 'not-hex' })).toBeUndefined()
  })
})
