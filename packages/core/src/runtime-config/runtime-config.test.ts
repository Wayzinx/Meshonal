import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import type { MeshonalConfig } from '../types.js'
import { applyRuntimePatch, patchRuntimeConfig, readRuntimeConfig, runtimeRevision } from './index.js'

const options = { builtinHarnesses: ['mock', 'codex', 'native'], acpPresets: ['gemini'], providerPresets: ['openai'] }
const config: MeshonalConfig = { project: { name: '原样保留' }, workflows: [], lead: { progressUpdates: true, maxHops: 8 },
  lessons: { enabled: true, dailyCalls: 3 }, route: { defaultWorkflow: 'standard' } }
const patch = (extra: object, source = config) => ({ baseRevision: runtimeRevision(source), reason: '  原样原因  ', ...extra })
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { force: true, recursive: true }))) })

it('规范化哈希忽略对象键序与无关段；读视图只包含运行时段', () => {
  const first = { ...config, roles: { dev: { harness: 'mock' }, test: { harness: 'codex' } } }
  const second = { ...config, project: { name: 'different' }, roles: { test: { harness: 'codex' }, dev: { harness: 'mock' } } }
  expect(runtimeRevision(first)).toBe(runtimeRevision(second))
  expect(readRuntimeConfig(first, { providers: [], acp: [] })).not.toHaveProperty('project')
})
it('系统角色精确映射，未提交键与同段其他键保留；null 只删除对应项', () => {
  const first = applyRuntimePatch(config, patch({ system: { lead: { harness: 'mock' }, route: { harness: 'mock' }, steward: { harness: 'codex' }, learner: { harness: 'mock' } } }), options)
  expect(first.config.lead).toEqual({ progressUpdates: true, maxHops: 8, harness: { harness: 'mock' } })
  expect(first.config.route).toEqual({ defaultWorkflow: 'standard', harness: { harness: 'mock' } })
  expect(first.config.lessons).toEqual({ enabled: true, dailyCalls: 3, learner: { harness: 'mock' } })
  const next = applyRuntimePatch(first.config, patch({ system: { lead: null, learner: null } }, first.config), options)
  expect(next.config.lead).toEqual(config.lead)
  expect(next.config.lessons).toEqual(config.lessons)
  expect(next.config.steward).toEqual({ harness: { harness: 'codex' } })
  expect(next.reason).toBe('  原样原因  ')
})
it('调度段逐键改，重试两项落在 retry；null 恢复默认，读视图放在一起', () => {
  const scheduling = { harness: { harness: 'codex', fallback: [{ harness: 'mock' }] }, strategy: 'ordered', limits: { space: 4, harness: { codex: 2 } }, resetWaitMinutes: 60, transientBackoffMs: [1000], maxSameFailure: 3 }
  const { config: saved, keys } = applyRuntimePatch(config, patch({ scheduling }), options)
  expect(saved.scheduling).toEqual({ harness: scheduling.harness, strategy: 'ordered', limits: scheduling.limits, resetWaitMinutes: 60 })
  expect(saved.retry).toEqual({ transientBackoffMs: [1000], maxSameFailure: 3 })
  expect(keys).toContain('scheduling.limits')
  expect(readRuntimeConfig(saved, { providers: [], acp: [] }).scheduling).toEqual(scheduling)
  const cleared = applyRuntimePatch(saved, patch({ scheduling: { harness: null, transientBackoffMs: null } }, saved), options).config
  expect(cleared.scheduling).toEqual({ strategy: 'ordered', limits: scheduling.limits, resetWaitMinutes: 60 })
  expect(cleared.retry).toEqual({ maxSameFailure: 3 })
})
it.each([
  [{ scheduling: { harness: { harness: 'absent' } } }, 'scheduling.harness.harness'],
  [{ scheduling: { strategy: 'smart' } }, 'scheduling.strategy'],
  [{ scheduling: { limits: { space: 0 } } }, 'scheduling.limits.space'],
  [{ scheduling: { limits: { harness: { codex: 1.5 } } } }, 'scheduling.limits.harness.codex'],
  [{ scheduling: { resetWaitMinutes: -1 } }, 'scheduling.resetWaitMinutes'],
  [{ scheduling: { transientBackoffMs: [7_200_000] } }, 'scheduling.transientBackoffMs'],
  [{ scheduling: { priority: 1 } }, 'scheduling.priority'],
  [{ models: { bad: { provider: 'absent', id: 'x' } } }, 'models.bad.provider'],
  [{ providers: { bad: { protocol: 'typo' } } }, 'providers.bad.protocol'],
  [{ providers: { bad: { protocol: 'openai-chat', endpoints: { typo: 'https://x.invalid' } } } }, 'providers.bad.endpoints.typo'],
  [{ providers: { bad: { protocol: 'openai-chat', endpoints: { 'anthropic-messages': 'https://u:p@x.invalid' } } } }, 'providers.bad.endpoints.anthropic-messages'],
  [{ roles: { dev: { harness: 'absent' } } }, 'roles.dev.harness'],
  [{ harnessOverrides: { codex: { disabled: true } }, roles: { dev: { harness: 'codex' } } }, 'roles.dev.harness'],
  [{ roles: { dev: { harness: 'mock', fallback: [{ harness: 'absent' }] } } }, 'roles.dev.fallback.0.harness'],
  [{ harnesses: { codex: { id: 'codex', kind: 'acp', preset: 'gemini' } } }, 'harnesses.codex'],
  [{ harnesses: { own: { id: 'own', kind: 'acp' } } }, 'harnesses.own'],
  [{ harnesses: { own: { id: 'different', kind: 'acp', preset: 'gemini' } } }, 'harnesses.own.id'],
  [{ providers: { p: { protocol: 'openai-chat' } }, models: { m: { provider: 'p', id: 'emb', kind: 'embedding' } } }, 'models.m.dimensions'],
  [{ system: { invalid: { harness: 'mock' } } }, 'system.invalid'],
  [{ roles: [] }, 'roles'],
  [{ project: { name: 'forbidden' } }, 'patch.project'],
])('非法补丁指明字段且不修改源配置：%j', (input, field) => {
  const before = structuredClone(config)
  expect(() => applyRuntimePatch(config, patch(input), options)).toThrow(field)
  expect(config).toEqual(before)
})
it('provider 可以登记同一把密钥的其他协议入口', () => {
  const ds = { protocol: 'openai-chat', baseURL: 'https://ds.invalid', endpoints: { 'anthropic-messages': 'https://ds.invalid/anthropic' } }
  expect(applyRuntimePatch(config, patch({ providers: { ds } }), options).config.providers).toEqual({ ds })
})
it('手填模型元数据可保存，默认推理档必须属于声明的档位', () => {
  const model = { provider: 'p', id: 'gpt-5.2', label: 'GPT', maxOutput: 1024, reasoning: true, efforts: ['high', 'max'], defaultEffort: 'high', input: ['text', 'image'], toolCall: false }
  const input = { providers: { p: { protocol: 'openai-chat' } }, models: { chosen: model } }
  expect(applyRuntimePatch(config, patch(input), options).config.models?.chosen).toEqual(model)
  for (const extra of [{ defaultEffort: 'medium' }, { efforts: ['none'] }, { maxOutput: 0 }, { reasoning: 'true' }, { input: [1] }]) {
    expect(() => applyRuntimePatch(config, patch({ ...input, models: { chosen: { ...model, ...extra } } }), options)).toThrow('models.chosen')
  }
})
it('遮盖值回填沿用旧配置且不将明文写入调用者请求', () => {
  const source = { ...config, harnessOverrides: { codex: { env: { NORMAL: 'old-value' } } } }
  const input = patch({ harnessOverrides: { codex: { env: { NORMAL: '[REDACTED]' } } } }, source)
  expect(applyRuntimePatch(source, input, options).config.harnessOverrides?.codex?.env?.NORMAL).toBe('old-value')
  expect(JSON.stringify(input)).not.toContain('old-value')
})
it('持锁检查 revision，保留其他段及键顺序；审计仅键名和原样 reason', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-runtime-patch-')); dirs.push(dir)
  const stores = await initProject(dir)
  await writeFile(join(dir, 'meshonal.config.json'), JSON.stringify(config))
  const input = patch({ providers: { local: { protocol: 'openai-chat', baseURL: 'http://example.invalid' } } })
  const outcomes = await Promise.allSettled([patchRuntimeConfig(stores, input, { type: 'human', id: 'owner' }, options), patchRuntimeConfig(stores, input, { type: 'human', id: 'owner' }, options)])
  expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(outcomes.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } })
  const persisted = JSON.parse(await readFile(join(dir, 'meshonal.config.json'), 'utf8'))
  expect(Object.keys(persisted).slice(0, 5)).toEqual(Object.keys(config))
  expect(persisted.project).toEqual(config.project)
  const audit = await readFile(join(dir, '.meshonal/space-events.jsonl'), 'utf8')
  expect(audit).toContain('providers.local')
  expect(audit).toContain('  原样原因  ')
  expect(audit).not.toContain('http://example.invalid')
})
it('运行时预构建失败不落盘也不写审计', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-runtime-prepare-')); dirs.push(dir)
  const stores = await initProject(dir)
  const before = await readFile(join(dir, 'meshonal.config.json'), 'utf8')
  await expect(patchRuntimeConfig(stores, patch({ roles: { dev: { harness: 'mock' } } }, stores.config), { type: 'human', id: 'owner' },
    { ...options, prepare: async () => { throw new Error('prepare failed') } })).rejects.toThrow('prepare failed')
  expect(await readFile(join(dir, 'meshonal.config.json'), 'utf8')).toBe(before)
  await expect(readFile(join(dir, '.meshonal/space-events.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('Claude 接法支持 cli/acp，拒绝未知值及其他内置 harness 的 transport', () => {
  const opts = { ...options, builtinHarnesses: [...options.builtinHarnesses, 'claude-code'] }
  for (const transport of ['cli', 'acp']) {
    const result = applyRuntimePatch(config, patch({ harnessOverrides: { 'claude-code': { transport } } }), opts)
    expect(result.config.harnessOverrides?.['claude-code']?.transport).toBe(transport)
  }
  for (const harnessOverrides of [{ 'claude-code': { transport: 'http' } }, { codex: { transport: 'acp' } }, { 'claude-code': { transport: null } }]) {
    expect(() => applyRuntimePatch(config, patch({ harnessOverrides }), opts)).toThrow(/transport/)
  }
})
