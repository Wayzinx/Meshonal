import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initProject } from '@meshonal/core'
import { createServer } from '@meshonal/server'
import { main } from '../index.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function captureMain(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ''
  let stderr = ''
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stdout.write)
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stderr.write)
  try {
    const code = await main(argv)
    return { code, stdout, stderr }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

describe('CLI mobile commands', () => {
  it('支持 mobile pair / ls / revoke 全流程', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-cli-mobile-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await initProject(dir, { name: 'CliMobileTest' })
    const server = await createServer({ projectDir: dir, port: 0 })
    cleanups.push(() => server.close())

    // 生成配对码（JSON 输出）
    const pairRun = await captureMain(['mobile', 'pair', '--hub', server.url, '--url', 'https://hub.example.com', '--json'])
    expect(pairRun.code).toBe(0)
    const pair = JSON.parse(pairRun.stdout) as { code: string; qrUri: string; hubUrl: string }
    expect(pair.hubUrl).toBe('https://hub.example.com')
    expect(pair.qrUri).toContain('meshonal://pair?')

    // 终端二维码输出模式
    const qrRun = await captureMain(['mobile', 'pair', '--hub', server.url, '--url', 'https://hub.example.com'])
    expect(qrRun.code).toBe(0)
    expect(qrRun.stdout).toContain('█')
    expect(qrRun.stdout).toContain('meshonal://pair?')

    // 手机兑换令牌
    const ex = await fetch(`${server.url}/api/mobile/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pair.code, deviceName: 'Test iPhone', platform: 'ios' }),
    })
    expect(ex.status).toBe(200)
    const { session } = await ex.json() as { session: { id: string } }

    // mobile ls
    const lsRun = await captureMain(['mobile', 'ls', '--hub', server.url, '--json'])
    expect(lsRun.code).toBe(0)
    const sessions = JSON.parse(lsRun.stdout) as Array<{ id: string; deviceName: string }>
    expect(sessions.some(s => s.id === session.id && s.deviceName === 'Test iPhone')).toBe(true)

    // mobile revoke
    const revokeRun = await captureMain(['mobile', 'revoke', session.id, '--hub', server.url, '--json'])
    expect(revokeRun.code).toBe(0)
    expect(JSON.parse(revokeRun.stdout)).toEqual({ revoked: session.id })

    const lsAfter = await captureMain(['mobile', 'ls', '--hub', server.url, '--json'])
    expect(JSON.parse(lsAfter.stdout)).toEqual([])
  })
})
