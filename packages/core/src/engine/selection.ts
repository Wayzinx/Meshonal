import type { SettingSource } from '../api.js'
import { explicitRoleHarness, suggestedRoleHarness } from '../store/role-profile.js'
import { canonicalJson } from '../util/hash.js'
import type { AgentProfile, HarnessAdapter, HarnessCapabilities, HarnessRequest, HarnessSelector, ModelConfig, Pairing, ProviderBridge, NodeDef, ProviderConfig, ProviderProtocol, RemoteTarget, MeshonalConfig, WorkflowDefinition } from '../types.js'


export interface SelectionContext {
  bridge?: ProviderBridge
  config: MeshonalConfig
  profiles: Record<string, AgentProfile>
  harnesses: Record<string, HarnessAdapter>
  resolveRemoteHarness?: (selector: HarnessSelector) => HarnessAdapter | undefined
}

/** 显式要求在远端设备池执行（指定 locality=remote，或给出了 nodeId / platform / tags）。 */
export function isRemoteTarget(target?: RemoteTarget): boolean {
  return Boolean(target && (target.locality === 'remote' || target.nodeId || target.platform || target.tags?.length))
}

/** provider 提供的全部协议：主协议在前，再是 endpoints 里的。 */
export function providerProtocols(provider: ProviderConfig): ProviderProtocol[] {
  return [...new Set([provider.protocol, ...Object.keys(provider.endpoints ?? {})])]
}

/** 直连按 harness 的协议偏好；桥接按 provider 的主协议优先。 */
export function providerFor(provider: ProviderConfig, accepts?: readonly ProviderProtocol[]): ProviderConfig | undefined {
  const protocol = (accepts ?? [provider.protocol]).find(p => p === provider.protocol || provider.endpoints?.[p])
  return protocol ? protocol === provider.protocol ? provider : { ...provider, protocol, baseURL: provider.endpoints![protocol] } : undefined
}

export function resolvePairing(capabilities: HarnessCapabilities, provider: ProviderConfig | undefined, bridge?: ProviderBridge, privacy = false): { pairing?: Pairing; target?: ProviderConfig; reason?: string } {
  if (!provider) return capabilities.requiresProvider || privacy ? { reason: privacy ? '已开启脱敏，必须配置可经协议桥的 provider' : '需要明确 provider 或模型别名' } : { pairing: { mode: 'builtin' } }
  if (!capabilities.customProvider) return { reason: '不支持 customProvider，该 harness 只能用自带模型' }
  const target = providerFor(provider, capabilities.providerProtocols)
  if (target && !privacy) return { pairing: { mode: 'direct', protocol: target.protocol }, target }
  for (const upstream of providerProtocols(provider)) {
    for (const protocol of capabilities.providerProtocols ?? []) {
      if (bridge?.supports(protocol, upstream)) return { pairing: { mode: 'bridge', protocol, upstream, ...(privacy ? { privacyMasked: true } : {}) }, target: providerFor(provider, [upstream]) }
    }
  }
  return { reason: `不支持 provider 协议 ${providerProtocols(provider).join(' / ')}；支持：${capabilities.providerProtocols?.join(' / ') || '无'}` }
}

export function harnessSelectors(selector: HarnessSelector): HarnessSelector[] {
  return [selector, ...(selector.fallback ?? []).flatMap(harnessSelectors)]
}

/** 自己没写备用时，把空间默认执行器连同它的备用接在后面；写了 fallback（哪怕是空数组）就照写的来。 */
function withSpaceFallback(selector: HarnessSelector, space: HarnessSelector | undefined): HarnessSelector {
  if (selector.fallback || !space) return selector
  const fallback = harnessSelectors(space).filter((other) => other.harness !== selector.harness || other.model !== selector.model || other.provider !== selector.provider)
    .map(({ fallback: _, ...other }) => other)
  return fallback.length ? { ...selector, fallback } : selector
}

type RoleContext = Pick<SelectionContext, 'config' | 'profiles'>

/** 老版本新建空间时，会把这一段原样拷进 lead.md / steward.md：不是人选的，设置页里给系统角色配过就以配的为准。 */
const LEGACY_TEMPLATE_HARNESS = canonicalJson({ harness: 'claude-code', fallback: [{ harness: 'codex' }] })
const systemHarness = (role: string, config: MeshonalConfig): HarnessSelector | undefined =>
  role === 'lead' ? config.lead?.harness : role === 'steward' ? config.steward?.harness : undefined

/** 角色自己的执行器来自哪一层：角色档案 > 角色默认（系统角色、roles）> 空间默认（scheduling.harness）> 内置模板；都没有时为空。 */
export function roleHarness(role: string, { config, profiles }: RoleContext): { harness: HarnessSelector; source: SettingSource } | undefined {
  const profile = profiles[role]
  const explicit = profile && explicitRoleHarness(profile)
  const system = systemHarness(role, config)
  const layers: Array<[SettingSource, HarnessSelector | undefined]> = [
    ['role', system && explicit && canonicalJson(explicit) === LEGACY_TEMPLATE_HARNESS ? undefined : explicit],
    ['role-default', system ?? config.roles?.[role]],
    ['space-default', config.scheduling?.harness],
    ['builtin', profile && suggestedRoleHarness(profile)],
  ]
  for (const [source, harness] of layers) if (harness) return { harness: withSpaceFallback(harness, config.scheduling?.harness), source }
  return undefined
}

/** 节点上写了就用节点的，否则按角色取。 */
export function findHarness(role: string, selector: HarnessSelector | undefined, context: RoleContext): HarnessSelector | undefined {
  return selector ? withSpaceFallback(selector, context.config.scheduling?.harness) : roleHarness(role, context)?.harness
}

export const missingHarness = (role: string): string =>
  `角色 ${role} 没有指定执行器。到「空间设置 › 调度」选一个空间默认执行器，或在「角色」里给它单独指定`

export function selectHarness(role: string, selector: HarnessSelector | undefined, context: SelectionContext, override?: string): HarnessSelector {
  if (!context.profiles[role]) throw new Error(`角色不存在：${role}`)
  const base = findHarness(role, selector, context)
  if (override) return { ...base, harness: override, fallback: undefined }
  if (!base) throw new Error(missingHarness(role))
  return base
}

export function resolveHarnessSelector(
  selector: HarnessSelector,
  config: MeshonalConfig,
  harnesses: Record<string, HarnessAdapter>,
  bridge?: ProviderBridge,
  resolveRemote?: (selector: HarnessSelector) => HarnessAdapter | undefined,
): {
  harness: HarnessAdapter; model?: string; provider?: HarnessRequest['provider']; modelConfig?: ModelConfig; pairing?: Pairing
} {
  let harness: HarnessAdapter | undefined
  if (isRemoteTarget(selector.target)) {
    harness = resolveRemote?.(selector)
    if (!harness) throw new Error(`未接入远端设备池，无法调度远端 harness：${selector.harness}`)
  } else {
    harness = Object.hasOwn(harnesses, selector.harness) ? harnesses[selector.harness] : undefined
    if (!harness && selector.target?.locality === 'any') harness = resolveRemote?.(selector)
  }
  if (!harness) throw new Error(`harness 不存在：${selector.harness}`)
  const alias = selector.model && config.models && Object.hasOwn(config.models, selector.model) ? config.models[selector.model] : undefined
  const model = alias?.id ?? selector.model
  const providerId = selector.provider ?? alias?.provider
  const configured = providerId !== undefined && config.providers && Object.hasOwn(config.providers, providerId) ? config.providers[providerId] : undefined
  if (providerId !== undefined && !configured) throw new Error(`provider 不存在：${providerId}`)
  const capabilities: HarnessCapabilities = harness.capabilities ?? {}
  const { pairing, target: provider, reason } = resolvePairing(capabilities, configured, bridge, config.bridge?.privacy?.enabled === true && harness.id !== 'mock')
  if (reason) throw new Error(`harness ${selector.harness} ${providerId && reason.includes('；支持：') ? reason.replace('；支持：', `（${providerId}）；支持：`) : reason}`)
  if (capabilities.requiresProvider && !model?.trim()) throw new Error(`harness ${selector.harness} 需要非空模型`)
  let modelConfig = alias?.provider === providerId ? alias : undefined
  if (!modelConfig) {
    const matching = Object.values(config.models ?? {}).filter((entry) => entry.provider === providerId && entry.id === model)
    if (matching.length === 1) modelConfig = matching[0]
  }
  return { harness, model, pairing, provider: provider ? { ...provider, id: providerId! } : undefined, modelConfig }
}

export function validateHarnessSelector(
  selector: HarnessSelector,
  config: MeshonalConfig,
  harnesses: Record<string, HarnessAdapter>,
  bridge?: ProviderBridge,
  resolveRemote?: (selector: HarnessSelector) => HarnessAdapter | undefined,
): void {
  for (const candidate of harnessSelectors(selector)) resolveHarnessSelector(candidate, config, harnesses, bridge, resolveRemote)
}

export function forEachRoleSelector(workflow: WorkflowDefinition, check: (role: string, selector?: HarnessSelector) => void): void {
  const visit = (nodes: NodeDef[]): void => {
    for (const node of nodes) {
      if (node.kind === 'agent' || node.kind === 'judge' || node.kind === 'planner') check(node.role, node.harness)
      else if (node.kind === 'review') { check(node.author.role, node.author.harness); for (const reviewer of node.reviewers) check(reviewer.role, reviewer.harness) }
      else if (node.kind === 'gate') { for (const item of node.checks) { if (item.kind === 'rubric') check(item.role) } }
      else if (node.kind === 'loop') visit(node.body)
      else if (node.kind === 'subflow') visit(node.workflow.nodes)
    }
  }
  visit(workflow.nodes)
}

export function validateWorkflowHarnesses(workflow: WorkflowDefinition, context: SelectionContext, override?: string): void {
  forEachRoleSelector(workflow, (role, selector) => validateHarnessSelector(selectHarness(role, selector, context, override), context.config, context.harnesses, context.bridge, context.resolveRemoteHarness))
}
