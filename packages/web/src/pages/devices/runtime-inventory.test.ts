import { describe, expect, it } from 'vitest'
import type { HarnessInfo } from '@meshonal/core'
import type { SpaceDevice } from '../../api/devices.js'
import { hubRows, remoteRows, runtimeDevices, runtimePath } from './runtime-inventory.js'

const codex: HarnessInfo = { id: 'codex', displayName: 'Codex', available: true, roles: [], capabilities: {}, source: 'builtin' }
const remote: SpaceDevice = { nodeId: 'hub', harness: 'auto', source: 'link', status: 'online' }
const agents = [
  { harness: 'codex', available: true, models: ['device-model'] },
  { harness: 'pi', available: true, models: ['private-model'] },
  { harness: 'gemini-cli', available: false, state: 'missing' as const },
]

describe('设备上的运行环境', () => {
  it('Hub 不占远端的节点 ID；页面链接可单独定位同名远端', () => {
    expect(runtimePath()).toBe('/settings?tab=runtime')
    expect(runtimePath(remote)).toBe('/settings?tab=runtime&device=hub')
  })
  it('本机只展示已发现并启用的设备执行器，自带模型不包括已下架项', () => {
    const rows = hubRows([
      { ...codex, own: { source: 'cache', models: [{ id: 'own', label: 'own', origin: 'harness' }, { id: 'old', label: 'old', origin: 'harness', deprecated: true }] } },
      { ...codex, id: 'mock' }, { ...codex, id: 'hidden', override: { disabled: true } }, { ...codex, id: 'absent', available: false },
      { ...codex, id: 'api', capabilities: { requiresProvider: true } },
      { ...codex, id: 'not-logged-in', ownReady: false },
    ])
    expect(rows.map(r => [r.id, r.models, r.state])).toEqual([['codex', ['own'], 'auth_unknown'], ['not-logged-in', [], 'needs_login']])
  })
  it('刷新失败时仍展示缓存模型，但不把旧清单标为实时结果', () => {
    const [row] = hubRows([{ ...codex, own: { source: 'cache', error: '未取得清单', models: [{ id: 'cached', label: 'cached', origin: 'harness' }] } }])
    expect(row).toMatchObject({ models: ['cached'], modelNote: '本次未取到新清单，显示上次结果' })
  })
  it('只使用本设备上报的模型；发现可执行文件不代表登录已验证', () => {
    expect(remoteRows({ ...remote, agents }).map(r => [r.id, r.models, r.state])).toEqual([
      ['codex', ['device-model'], 'auth_unknown'], ['pi', ['private-model'], 'auth_unknown'],
    ])
    expect(remoteRows(remote)).toEqual([])
    expect(remoteRows({ ...remote, harness: 'codex' })).toMatchObject([{ id: 'codex', state: 'auth_unknown', models: [] }])
    expect(remoteRows({ ...remote, harness: 'codex', status: 'offline' })).toEqual([])
  })
  it('个人设备要求本人、已批准，并且只显示获准的 Agent', () => {
    const mine = { ...remote, agents, personal: { approved: true, mine: true, allowedAgents: ['codex'] } }
    const other = { ...mine, personal: { ...mine.personal, mine: false } }
    const pending = { ...mine, personal: { ...mine.personal, approved: false } }
    expect(runtimeDevices([remote, mine, other, pending])).toEqual([remote, mine])
    expect(remoteRows(mine).map(r => r.id)).toEqual(['codex'])
    expect(remoteRows(other)).toEqual([])
    expect(remoteRows(pending)).toEqual([])
  })
})
