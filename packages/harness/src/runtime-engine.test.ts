import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildTakeoverResumeArgs, detectTerminalMenuPrompt, discoverExternalSessions, HerdrSocketClient, resolveRuntimeEngine } from './runtime-engine.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('docs/design/40 可选 herdr 运行时、终端菜单提取与外部会话发现', () => {
  it('未安装 herdr 时无感回退纯 Node direct；socket 可达时自动启用 herdr', async () => {
    const missing = join(tmpdir(), `no-herdr-${Date.now()}.sock`)
    expect((await resolveRuntimeEngine('auto', missing)).engine).toBe('direct')
    expect((await resolveRuntimeEngine('herdr', missing)).fallbackUsed).toBe(true)

    const dir = await mkdtemp(join(tmpdir(), 'meshonal-herdr-'))
    dirs.push(dir)
    const sockPath = join(dir, 'herdr.sock')
    const server = createServer((conn) => {
      conn.on('data', (buf) => {
        const req = JSON.parse(buf.toString().trim()) as { method: string }
        if (req.method === 'pane.list') {
          conn.write(`${JSON.stringify({ result: { panes: [{ paneId: 'p1', name: 'meshonal:dev', state: 'working' }] } })}\n`)
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
    try {
      const status = await resolveRuntimeEngine('auto', sockPath)
      expect(status.engine).toBe('herdr')
      const client = new HerdrSocketClient(sockPath)
      const panes = await client.listPanes()
      expect(panes[0]!.paneId).toBe('p1')
      expect(panes[0]!.state).toBe('working')
    } finally {
      server.close()
    }
  })

  it('终端交互菜单辅助提取与外部原生 JSONL 会话扫描接管', async () => {
    const trust = detectTerminalMenuPrompt('Do you trust the files in this folder?\n1. Yes, proceed\n2. No')
    expect(trust?.kind).toBe('folder_trust')
    const menu = detectTerminalMenuPrompt('Select an action:\n> 1. Allow once\n  2. Always allow\n  3. Deny')
    expect(menu?.kind).toBe('numbered_menu')
    expect(menu?.options).toHaveLength(3)
    const yn = detectTerminalMenuPrompt('Apply patch to main.ts? (y/N)')
    expect(yn?.kind).toBe('yes_no')

    const fakeHome = await mkdtemp(join(tmpdir(), 'meshonal-home-'))
    dirs.push(fakeHome)
    const claudeDir = join(fakeHome, '.claude', 'projects', 'demo')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(
      join(claudeDir, 'sess-123.jsonl'),
      `${JSON.stringify({ sessionId: 'sess-123', cwd: '/work/demo-app', text: '正在排查登录超时问题' })}\n`,
    )
    const sessions = await discoverExternalSessions({ homeDir: fakeHome })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.harness).toBe('claude-code')
    expect(sessions[0]!.sessionId).toBe('sess-123')
    expect(buildTakeoverResumeArgs(sessions[0]!)).toEqual({ bin: 'claude', args: ['--resume', 'sess-123'] })
  })
})
