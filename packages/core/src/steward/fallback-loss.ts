import { relative } from 'node:path'
import { harnessSelectors, roleHarness } from '../engine/selection.js'
import { parseRoleProfile } from '../store/role-profile.js'
import type { MeshonalConfig } from '../types.js'
import type { StewardSpace } from './contracts.js'

/** 真正生效的备用个数：档案没写备用时会接上空间默认的（docs/design/49 §1）。 */
function fallbackCount(config: MeshonalConfig, markdown: string, role: string): number {
  try {
    const found = roleHarness(role, { config, profiles: { [role]: parseRoleProfile(markdown, role) } })
    return found ? harnessSelectors(found.harness).length - 1 : 0
  } catch { return 0 }
}

/** 这次改档案会不会让角色失去全部备用执行器；会就返回角色名。 */
export function roleLosingFallback(space: Pick<StewardSpace, 'dir' | 'stores'>, path: string, before: string, after: string): string | undefined {
  const agents = relative(space.dir, space.stores.paths.agents)
  if (!path.startsWith(`${agents}/`) || !path.endsWith('.md')) return undefined
  const role = path.slice(agents.length + 1, -3)
  const { config } = space.stores
  return fallbackCount(config, before, role) > 0 && fallbackCount(config, after, role) === 0 ? role : undefined
}

export const fallbackLossWarning = (roles: string[]): string =>
  `会清空 ${roles.length} 个角色的备用执行器（${roles.slice(0, 6).join('、')}${roles.length > 6 ? ' 等' : ''}）：之后登录过期、额度用完或 agent 进程退出时不会自动换一个，流程会停下来等人`
