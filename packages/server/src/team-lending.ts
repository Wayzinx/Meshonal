import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SpaceMember } from '@meshonal/core'
import type { TeamHubScope } from './team-hub.js'
import { checkTeamPath, missingFile, storagePath, teamFileLock, writeTeamJson } from './team-storage.js'

/**
 * 机主借给空间的设备（docs/design/43 第二阶段）。空间这边只记「哪台设备借给了我、它的队列在哪」；
 * 借没借、借到什么范围以设备登记为准：收回以后指针留着，只用来查以前派过的作业。
 */
interface LentFile { version: 1; spaceId: string; devices: Array<{ hub: string; nodeId: string }> }

export interface LentHub { spaceId: string; hub: TeamHubScope; nodeIds: string[] }

const lentFile = (stores: TeamHubScope) => storagePath(join(stores.meshonalDir, 'runs', '.team-hub', 'lent.json'))

async function read(file: string): Promise<LentFile | undefined> {
  await checkTeamPath(file)
  const raw = await readFile(file, 'utf8').catch(error => { if (!missingFile(error)) throw error })
  if (raw === undefined) return
  const value: LentFile = JSON.parse(raw)
  if (value.version !== 1 || !Array.isArray(value.devices)) throw new Error('借用设备清单格式不合法')
  return value
}

export async function lentHubs(stores: TeamHubScope): Promise<LentHub[]> {
  const lent = await read(lentFile(stores))
  const hubs = new Map<string, string[]>()
  for (const { hub, nodeId } of lent?.devices ?? []) hubs.set(hub, [...hubs.get(hub) ?? [], nodeId])
  return [...hubs].map(([meshonalDir, nodeIds]) => ({ spaceId: lent!.spaceId, hub: { meshonalDir, config: {} }, nodeIds }))
}

export async function pointLentDevice(stores: TeamHubScope, spaceId: string, nodeId: string, hub: TeamHubScope): Promise<void> {
  const file = lentFile(stores)
  await teamFileLock(file, async () => {
    const devices = (await read(file))?.devices ?? []
    const known = devices.find(item => item.nodeId === nodeId)
    if (known?.hub === hub.meshonalDir) return
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeTeamJson(file, { version: 1, spaceId, devices: [...devices.filter(item => item !== known), { hub: hub.meshonalDir, nodeId }] } satisfies LentFile)
  })
}

/** 机主还能把设备用在这个空间：得是有执行权限的成员；没配成员表的本机项目不限。 */
export const canLend = (members: SpaceMember[] | undefined, ownerId: string): boolean =>
  !members?.length || members.some(member => member.id === ownerId && member.role !== 'viewer')
