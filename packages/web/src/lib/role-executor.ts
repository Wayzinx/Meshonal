import type { AgentRoleView, HarnessSelector, RuntimeConfig, SettingSource } from '@meshonal/core'

/** 执行器来自哪一层（docs/design/49 §1）：角色、共享资源、调度三处同一套说法。 */
export const SETTING_SOURCE: Record<SettingSource, string> = { role: '角色档案', 'role-default': '角色默认', 'space-default': '空间默认', builtin: '内置建议' }

type Layers = Pick<RuntimeConfig, 'roles' | 'system' | 'scheduling'>
type Followed = { harness: HarnessSelector; source: SettingSource }

/** 角色默认这一层：Lead、总管存在系统角色里，其余按角色名。 */
export const roleDefault = (cfg: Layers, role: string): HarnessSelector | undefined =>
  (role === 'lead' || role === 'steward' ? cfg.system[role] : undefined) ?? cfg.roles[role]

/** 档案里写了、也真的在用的那个。老版本新建空间自带的一段会被系统角色配置盖过，不算人选的。 */
export const pinnedHarness = (role: AgentRoleView): HarnessSelector | undefined =>
  role.effective?.source === 'role' ? role.harness : undefined

/** 档案里不写时会用哪个；档案现在写着、下面几层又都没配时不知道，返回空。 */
export function followedHarness(cfg: Layers, role: AgentRoleView): Followed | undefined {
  if (role.effective && role.effective.source !== 'role') return role.effective
  const own = roleDefault(cfg, role.role)
  if (own) return { harness: own, source: 'role-default' }
  return cfg.scheduling.harness && { harness: cfg.scheduling.harness, source: 'space-default' }
}

/** 存之前去掉空字段；fallback 的空数组有意义（只用这一个，不换），要留着。 */
export const cleanSelector = (selector: HarnessSelector): HarnessSelector => JSON.parse(JSON.stringify(selector)) as HarnessSelector

/** 失败时按顺序能换的：自己写了就用自己的，没写就接空间默认（去掉和自己一样的）。 */
export function backupsOf(selector: HarnessSelector, space?: HarnessSelector): HarnessSelector[] {
  if (selector.fallback || !space) return selector.fallback ?? []
  return [space, ...(space.fallback ?? [])].filter((other) => other.harness !== selector.harness || other.model !== selector.model || other.provider !== selector.provider)
}
