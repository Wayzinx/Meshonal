import { expect, it } from 'vitest'
import type { AgentRoleView } from '@meshonal/core'
import { backupsOf, cleanSelector, followedHarness, pinnedHarness, roleDefault } from './role-executor'

const cfg = { roles: { dev: { harness: 'codex' }, lead: { harness: 'pi' } }, system: { lead: { harness: 'trae' } }, scheduling: { harness: { harness: 'claude-code', fallback: [{ harness: 'codex', model: 'gpt' }] } } }
const role = (id: string, extra: Partial<AgentRoleView> = {}) => ({ role: id, ...extra }) as AgentRoleView

it('角色默认：Lead 先看系统角色，其余按角色名', () => {
  expect(roleDefault(cfg, 'lead')).toEqual({ harness: 'trae' })
  expect(roleDefault(cfg, 'dev')).toEqual({ harness: 'codex' })
  expect(roleDefault(cfg, 'pm')).toBeUndefined()
})

it('档案里写了但没生效的，不当成人选的', () => {
  const harness = { harness: 'claude-code' }
  expect(pinnedHarness(role('lead', { harness, effective: { harness, source: 'role' } }))).toBe(harness)
  expect(pinnedHarness(role('lead', { harness, effective: { harness: { harness: 'trae' }, source: 'role-default' } }))).toBeUndefined()
})

it('改成跟随之后用哪个：先角色默认，再空间默认；都没有就不知道', () => {
  const pinned = { harness: { harness: 'pi' }, effective: { harness: { harness: 'pi' }, source: 'role' as const } }
  expect(followedHarness(cfg, role('dev', pinned))?.source).toBe('role-default')
  expect(followedHarness(cfg, role('pm', pinned))).toEqual({ harness: cfg.scheduling.harness, source: 'space-default' })
  expect(followedHarness({ roles: {}, system: {}, scheduling: {} }, role('pm', pinned))).toBeUndefined()
})

it('没写备用就接空间默认；写成空数组表示不换，保存时要留着', () => {
  expect(backupsOf({ harness: 'pi' }, cfg.scheduling.harness).map((s) => s.harness)).toEqual(['claude-code', 'codex'])
  expect(backupsOf({ harness: 'codex', model: 'gpt' }, cfg.scheduling.harness).map((s) => s.harness)).toEqual(['claude-code'])
  expect(backupsOf({ harness: 'pi', fallback: [] }, cfg.scheduling.harness)).toEqual([])
  expect(cleanSelector({ harness: 'pi', model: undefined, fallback: [] })).toEqual({ harness: 'pi', fallback: [] })
})
