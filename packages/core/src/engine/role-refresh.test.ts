import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import { parseRoleProfile } from '../store/role-profile.js'
import { harnessSelectors, roleHarness, selectHarness } from './selection.js'
import { createEngine } from './index.js'
import { agent, defineWorkflow } from '../dsl.js'
import type { AgentProfile, HarnessAdapter, HarnessSelector, MeshonalConfig } from '../types.js'
const roots: string[] = []
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }) })
const markdown = (harness = '') => `---\ntitle: 开发\n${harness}\n---\n正文`
const profile = (harness?: string) => ({ dev: parseRoleProfile(markdown(harness), 'dev') })
it('节点 > 角色档案 > 角色默认 > 空间默认 > 内置模板，一层都没有就报错说明去哪里配', () => {
  const base: MeshonalConfig = { project: { name: 'test' }, workflows: [] }
  const pick = (config: Partial<MeshonalConfig>, profiles: Record<string, AgentProfile>, node?: HarnessSelector) =>
    selectHarness('dev', node, { config: { ...base, ...config }, profiles, harnesses: {} }).harness
  const roles = { dev: { harness: 'by-role-default' } }, scheduling = { harness: { harness: 'by-space' } }
  expect(pick({ roles, scheduling }, profile('harness: by-profile'), { harness: 'by-node' })).toBe('by-node')
  expect(pick({ roles, scheduling }, profile('harness: by-profile'))).toBe('by-profile')
  expect(pick({ roles, scheduling }, profile())).toBe('by-role-default')
  expect(pick({ scheduling }, profile())).toBe('by-space')
  // 内置模板写的只是建议：空间配过默认就以空间的为准，什么都没配才用它
  expect(pick({ scheduling }, profile('suggestedHarness: by-template'))).toBe('by-space')
  expect(pick({}, profile('suggestedHarness: by-template'))).toBe('by-template')
  expect(() => pick({}, profile())).toThrow('角色 dev 没有指定执行器')
})
it('没写备用就接上空间默认和它的备用，写了空数组就只用这一个', () => {
  const config: MeshonalConfig = { project: { name: 'test' }, workflows: [], scheduling: { harness: { harness: 'codex', model: 'big', fallback: [{ harness: 'claude-code' }, { harness: 'trae' }] } } }
  const chain = (harness: string) => harnessSelectors(roleHarness('dev', { config, profiles: profile(harness) })!.harness).map(item => item.harness)
  expect(chain('harness: antigravity')).toEqual(['antigravity', 'codex', 'claude-code', 'trae'])
  expect(chain('harness: claude-code')).toEqual(['claude-code', 'codex', 'trae'])
  expect(chain('harness: { harness: antigravity, fallback: [{ harness: trae }] }')).toEqual(['antigravity', 'trae'])
  expect(chain('harness: { harness: antigravity, fallback: [] }')).toEqual(['antigravity'])
})
it('Lead 和总管也是档案优先，其次才是系统角色配置', () => {
  const config: MeshonalConfig = { project: { name: 'test' }, workflows: [], lead: { harness: { harness: 'lead-config' } }, steward: { harness: { harness: 'steward-config' } } }
  const own = (role: string, harness?: string) => roleHarness(role, { config, profiles: { [role]: parseRoleProfile(markdown(harness), role) } })
  expect(own('lead', 'harness: from-profile')).toEqual({ harness: { harness: 'from-profile' }, source: 'role' })
  expect(own('lead')).toEqual({ harness: { harness: 'lead-config' }, source: 'role-default' })
  expect(own('steward')).toEqual({ harness: { harness: 'steward-config' }, source: 'role-default' })
  // 老空间里原样拷来的模板不算人选的，不能盖住设置页里配过的
  expect(own('lead', 'harness: { harness: claude-code, fallback: [{ harness: codex }] }')).toEqual({ harness: { harness: 'lead-config' }, source: 'role-default' })
})
it('启动时读取新档案覆盖缓存；未写 harness 使用空间路由，已有档案保持优先', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-role-refresh-')); roots.push(root)
  const stores = await initProject(root)
  stores.config.roles = { dev: { harness: 'space' } }
  const req = await stores.workspaces.createRequirement({ title: '角色刷新' })
  const calls: string[] = []
  const adapter = (id: string): HarnessAdapter => ({ id, displayName: id, available: async () => ({ ok: true }), run: async request => { calls.push(id); expect(request.systemAppend).toContain('新正文'); return { ok: true, finalText: '完成' } } })
  const engine = createEngine({ stores, profiles: { dev: parseRoleProfile('---\nharness: stale\n---\n旧正文', 'dev') }, harnesses: { space: adapter('space'), role: adapter('role') }, knowledge: [] })
  const workflow = defineWorkflow({ id: 'roles', title: '角色', version: '1', stages: [], nodes: [agent({ id: 'work', title: '工作', role: 'dev', prompt: 'test' })] })
  await writeFile(join(stores.paths.agents, 'dev.md'), '---\ntitle: 开发\n---\n新正文')
  expect((await engine.start({ workflow, requirementId: req.id })).status).toBe('succeeded')
  await writeFile(join(stores.paths.agents, 'dev.md'), '---\nharness: role\n---\n新正文')
  expect((await engine.start({ workflow, requirementId: req.id })).status).toBe('succeeded')
  expect(calls).toEqual(['space', 'role'])
})
