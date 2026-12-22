import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Proposal, Risk } from '../api.js'
import { initProject } from '../store/project.js'
import { openRisks } from './risks.js'
import { spaceNeeds } from './space-needs.js'
import { StewardStore } from './store.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-needs-'))
  roots.push(root)
  const stores = await initProject(root)
  return { space: { id: 'shop', stores }, steward: new StewardStore(join(stores.meshonalDir, 'space-steward')) }
}
const at = '2026-12-20T08:00:00.000Z', now = new Date('2026-12-20T09:00:00Z')
const extra = async () => [{ key: 'knowledge:shop//kb/stale', kind: 'knowledge' as const, level: 'medium' as const, spaceId: 'shop', title: '知识库过期', detail: '30 天没更新', evidence: [{ label: '知识库', href: '/s/shop/knowledge/kb' }], firstSeenAt: at, lastSeenAt: at, actions: [] }]

it('空间总管待批准的提案和还开着的风险都进清单', async () => {
  const { space, steward } = await setup()
  const proposal: Proposal = { id: 'p1', threadId: 't1', title: '改角色', summary: '两处', risk: 'low', steps: [], hash: 'h', status: 'pending', createdAt: at, createdBy: { type: 'system', id: 'steward' } }
  await steward.write('proposals/p1.json', proposal)
  await steward.write('proposals/p2.json', { ...proposal, id: 'p2', status: 'applied' })
  const items = await spaceNeeds(space, { requirements: [], attention: [] }, now, extra)
  expect(items.map((item) => item.key)).toEqual(['proposal:p1', 'risk:knowledge:shop//kb/stale'])
  expect(items[1]?.href).toBe('/knowledge/kb')
})

it('稍后提醒没到点、已忽略的不出现；到点后回来，首次出现时间不变', async () => {
  const { space, steward } = await setup()
  const known = (state: Risk['state'], snoozedUntil?: string) => steward.write('risks.json', { 'knowledge:shop//kb/stale': { key: 'knowledge:shop//kb/stale', state, snoozedUntil, firstSeenAt: '2026-12-01T00:00:00.000Z' } })
  const open = () => openRisks(steward, space, now, extra)
  await known('ignored')
  expect(await open()).toEqual([])
  await known('snoozed', '2026-12-20T10:00:00Z')
  expect(await open()).toEqual([])
  await known('snoozed', '2026-12-20T08:30:00Z')
  expect(await open()).toMatchObject([{ state: 'open', firstSeenAt: '2026-12-01T00:00:00.000Z' }])
})
