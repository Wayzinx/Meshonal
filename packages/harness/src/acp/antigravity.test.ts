import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import type { MeshonalConfig } from '@meshonal/core'
import { acpCommand, createHarnesses, harnessCommand } from '../index.js'

const preset = { id: 'antigravity', kind: 'acp', preset: 'antigravity' } as const
const config: MeshonalConfig = { project: { name: 'test' }, workflows: [] }

it('无需注册即可发现原生 agy，握手、列模型、运行都走同一个 ACP 启动命令', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-agy-'))
  try {
    const agy = join(dir, 'agy'), sidecar = join(dir, 'antigravity-acp')
    const fake = fileURLToPath(new URL('../testing/fake-acp-agent.mjs', import.meta.url))
    const env = { PATH: dir, FAKE_ACP_SCENARIO: JSON.stringify({ models: { availableModels: [{ modelId: 'fixture', name: 'Fixture' }] } }) }
    const cfg = { ...config, harnessOverrides: { antigravity: { env } } }
    const missing = createHarnesses({ config: cfg }).antigravity!
    expect(await missing.available()).toMatchObject({ ok: false, reason: expect.stringContaining('ENOENT') })
    await writeFile(sidecar, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    expect(acpCommand({ ...preset, env })).toEqual([sidecar])
    await writeFile(agy, `#!/bin/sh\n[ "$1" = acp ] || exit 2\nexec "${process.execPath}" "${fake}"\n`, { mode: 0o700 })
    const h = createHarnesses({ config: cfg }).antigravity!
    expect(harnessCommand(h)).toEqual([agy, 'acp'])
    expect(await h.available()).toMatchObject({ ok: true })
    expect(await h.listModels!()).toMatchObject([{ id: 'fixture' }])
    expect(await h.run({ cwd: dir, prompt: 'fixture' }, () => {})).toMatchObject({ ok: true, sessionId: 'fake-session' })
    expect(acpCommand({ ...preset, env, command: [sidecar, '--stdio'] })).toEqual([sidecar, '--stdio'])
    const explicit = { ...config, harnessOverrides: { antigravity: { command: sidecar } } }
    expect(harnessCommand(createHarnesses({ config: explicit }).antigravity!)).toEqual([sidecar])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('Claude 的 ACP 接法也能从托管的设备 PATH 启动', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-claude-acp-'))
  try {
    vi.stubEnv('MESHONAL_AGENTS_DIR', dir)
    await mkdir(join(dir, 'bin'))
    const fake = fileURLToPath(new URL('../testing/fake-acp-agent.mjs', import.meta.url))
    await writeFile(join(dir, 'bin', 'fixture-claude-acp'), `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`, { mode: 0o700 })
    const h = createHarnesses({ config: { ...config, harnessOverrides: { 'claude-code': { transport: 'acp', command: 'fixture-claude-acp' } } } })['claude-code']!
    expect(await h.available()).toMatchObject({ ok: true })
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }) }
})

it('保留旧空间自行配置的同名 adapter；停用后不进入执行注册表', () => {
  const c = { ...config, harnesses: [{ ...preset, command: ['/custom/acp', '--stdio'] }] }
  expect(harnessCommand(createHarnesses({ config: c }).antigravity!)).toEqual(['/custom/acp', '--stdio'])
  expect(createHarnesses({ config: { ...config, harnessOverrides: { antigravity: { disabled: true } } } }).antigravity).toBeUndefined()
})
