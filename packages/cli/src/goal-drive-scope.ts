import { assertRequirementId } from '@meshonal/core'

export function goalDriveAllowlist(raw: string | undefined): ReadonlyMap<string, ReadonlySet<string>> | undefined {
  if (!raw?.trim()) return undefined
  const spaces = new Map<string, Set<string>>()
  for (const entry of raw.split(',')) {
    const [space, requirement, ...extra] = entry.trim().split('/')
    try {
      if (!space || !requirement || extra.length) throw new Error('缺少空间或需求 ID')
      assertRequirementId(space)
      assertRequirementId(requirement)
    } catch (error) { throw new Error('MESHONAL_GOAL_DRIVE_ALLOWLIST 必须是逗号分隔的 spaceId/requirementId，不支持通配符', { cause: error }) }
    const ids = spaces.get(space) ?? new Set<string>()
    ids.add(requirement)
    spaces.set(space, ids)
  }
  return spaces
}
