import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { acpCommand, createHarnesses } from './index.js'
import { parseDeviceModels } from './device-models.js'

it('Pi 返回的是提供方与模型的组合，而不是第一列或表头', () => {
  const text = 'Warning: No models match pattern\nprovider model context output\nalpha first 200K 32K\nalpha second 1M 32K\nlegacy:org/model\nNo models match pattern\n'
  expect(parseDeviceModels('pi', text).map(m => m.id)).toEqual(['alpha/first', 'alpha/second', 'legacy/org/model'])
})
it('Cursor 和 OpenCode 的目录不接受诊断行', () => {
  expect(parseDeviceModels('cursor-agent', 'Available models\ncomposer - Composer (default)\nError: open settings')).toEqual([{ id: 'composer', label: 'Composer (default)', origin: 'harness' }])
  expect(parseDeviceModels('opencode', 'Usage: opencode models\nprovider/a\nprovider/a\nprovider/b').map(m => m.id)).toEqual(['provider/a', 'provider/b'])
})
it('Hub 列模型用与执行相同的命令覆盖和设备环境', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-catalog-'))
  try {
    const bin = join(dir, 'my-cursor')
    await writeFile(bin, `#!${process.execPath}\nif(process.argv[2]!=='--list-models'||process.env.DEVICE_TEST!=='same')process.exit(1);console.log('fixture - My Fixture')`, { mode: 0o700 })
    const registry = createHarnesses({ config: { project: { name: 'x' }, workflows: [], harnessOverrides: { 'cursor-agent': { command: bin, env: { DEVICE_TEST: 'same' } } } } })
    expect(await registry['cursor-agent']!.listModels!()).toMatchObject([{ id: 'fixture' }])
    const tools = join(dir, 'tools'); await mkdir(tools)
    for (const [preset, name, args] of [['claude', 'claude-agent-acp', []], ['codex', 'codex-acp', []], ['gemini', 'gemini', ['--acp']], ['copilot', 'copilot', ['--acp']]] as const) {
      const local = join(tools, name); await writeFile(local, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
      expect(acpCommand({ id: preset, preset, kind: 'acp', env: { PATH: tools } })).toEqual([local, ...args])
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('只为本机确实装有的可选 ACP 注册；已有同名配置和插件优先', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-optional-'))
  try {
    vi.stubEnv('PATH', dir)
    const exe = join(dir, 'goose'); await writeFile(exe, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    const { harnessCommand } = await import('./index.js')
    expect(harnessCommand(createHarnesses().goose!)).toEqual([exe, 'acp'])
    const withPlugins = createHarnesses({ pluginIds: ['goose', 'antigravity'] })
    expect(withPlugins.goose).toBeUndefined(); expect(withPlugins.antigravity).toBeUndefined()
    const custom = createHarnesses({ config: { project: { name: 'f' }, workflows: [], harnesses: [{ id: 'goose', kind: 'acp', command: ['/custom'] }] } })
    expect(harnessCommand(custom.goose!)).toEqual(['/custom'])
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }) }
})
