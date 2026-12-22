import { clearHarnessAvailability } from './harness-availability.js'
import { assertSecretName, harnessSelectors, patchRuntimeConfig, providerProtocols, readRuntimeConfig, RuntimeConfigError, findHarness, setLocalSecret, systemWrite, validateHarnessSelector,
  type EngineDeps, type ProviderBridge, type ProjectStores, type RuntimeConfig, type RuntimeTestRequest, type MeshonalConfig } from '@meshonal/core'
import { ACP_PRESETS, PROVIDER_PRESETS, optionalAcp, createHarnesses, providerConfig, collectSecrets, createRedactor, withProviderPresets } from '@meshonal/harness'
import { actor, authorize, body, HttpError, text } from './http.js'
import type { Handler } from './routes.js'
import type { M3Callbacks } from './m3-routes.js'
import { testRuntime } from './runtime-test.js'
import { auditSpace } from './space.js'
import { agentInstallJob, listAgentSetup, setupSpecOf, startAgentInstall } from './agent-setup.js'
import { agentSecretName } from '@meshonal/harness'
import { createRuntimeModelCatalog } from './runtime-catalog.js'
import { RuntimeQuotaService, type RuntimeQuotaOptions } from './runtime-quota.js'
import { schedulingView } from './scheduling-view.js'
import { providerBrands, type CatalogCallbacks } from './catalog.js'

export interface RuntimeCallbacks {
  bridge?: ProviderBridge
  catalogFetch?: typeof fetch
  quotaOptions?: RuntimeQuotaOptions
  prepareRuntime?(stores: ProjectStores, config: MeshonalConfig): Promise<() => void>
}
const presets: RuntimeConfig['presets'] = {
  providers: Object.entries(PROVIDER_PRESETS).map(([id, config]) => ({ id, displayName: providerBrands[id]!, protocol: config.protocol, baseURL: config.baseURL, ...('apiKeyEnv' in config ? { apiKeyEnv: config.apiKeyEnv } : {}), ...('endpoints' in config ? { endpoints: config.endpoints } : {}) })),
  acp: ACP_PRESETS,
}

/** 角色档案（含备用）还指着的 harness 不能删或停用：档案不走配置校验，删掉后这个角色会在加载时被悄悄跳过。 */
function assertProfilesKeepHarnesses(runtime: EngineDeps | undefined, config: MeshonalConfig, builtinHarnesses: string[]) {
  if (!runtime) return
  const after = new Set([
    ...builtinHarnesses.filter(id => !config.harnessOverrides?.[id]?.disabled),
    ...(config.harnesses ?? []).map(h => h.id),
    ...Object.keys(runtime.harnesses).filter(id => !builtinHarnesses.includes(id) && !runtime.stores.config.harnesses?.some(h => h.id === id)),
  ])
  const removed = new Set(Object.keys(runtime.harnesses).filter(id => !after.has(id)))
  if (!removed.size) return
  const users = new Map<string, string[]>()
  for (const role of Object.keys(runtime.profiles)) {
    const selector = findHarness(role, undefined, { config, profiles: runtime.profiles })
    if (!selector) continue
    const [primary, ...backups] = harnessSelectors(selector)
    if (removed.has(primary!.harness)) users.set(primary!.harness, [...users.get(primary!.harness) ?? [], role])
    for (const id of new Set(backups.map(s => s.harness).filter(id => removed.has(id) && id !== primary!.harness))) users.set(id, [...users.get(id) ?? [], `${role}（备用）`])
  }
  if (users.size) throw new RuntimeConfigError(400, [...users].map(([id, roles]) => `harness ${id} 仍被角色使用：${roles.join('、')}`).join('；') + '。先在角色设置里换掉再删除或停用')
}

function view(config: MeshonalConfig): RuntimeConfig {
  const value = readRuntimeConfig(config, presets, providerConfig)
  const redact = createRedactor(collectSecrets(undefined, config.providers))
  // 旧配置允许内联 header/env；设置页只得到遮盖值，补丁回传遮盖值时沿用原值。
  for (const p of Object.values(value.providers)) if (p.headers) p.headers = Object.fromEntries(Object.keys(p.headers).map(k => [k, '[REDACTED]']))
  for (const h of [...value.harnesses, ...Object.values(value.harnessOverrides)]) if (h.env) h.env = Object.fromEntries(Object.keys(h.env).map(k => [k, '[REDACTED]']))
  const safe = JSON.parse(redact(JSON.stringify(value))) as RuntimeConfig
  safe.revision = value.revision
  return safe
}

export function runtimeRoutes(add: (method: string, path: string, handler: Handler) => void, options: RuntimeCallbacks & M3Callbacks & CatalogCallbacks) {
  const catalog = createRuntimeModelCatalog(options)
  const quota = new RuntimeQuotaService(options.quotaOptions)
  add('GET', '/api/space/runtime/quota', ({ stores, url }) => quota.get(stores, url.searchParams.get('sync') === '1'))
  add('POST', '/api/space/runtime/quota/refresh', async ({ stores, request }) => {
    authorize(request, stores, 'member')
    return quota.refresh(stores)
  })
  add('GET', '/api/space/runtime/catalog', ({ stores, url }) => catalog.get(stores, url.searchParams.get('includeTest') === '1'))
  add('POST', '/api/space/runtime/catalog/refresh', async ({ stores, request }) => {
    authorize(request, stores, 'owner')
    const input = await body(request)
    return catalog.refresh(stores, input.target)
  })
  add('GET', '/api/space/runtime', ({ stores }) => view(stores.config))
  add('GET', '/api/space/scheduling', ({ stores }) => schedulingView(stores))
  add('PATCH', '/api/space/runtime', async ({ stores, request }) => {
    authorize(request, stores, 'owner')
    const input = await body(request)
    const runtime = await options.resolveRuntime?.(stores)
    // 设备新增了可发现的预设，也不能抢占空间已有的显式注册。删除同名覆盖后才恢复自动项。
    const edits: Record<string, unknown> = input.harnesses && typeof input.harnesses === 'object' ? input.harnesses as Record<string, unknown> : {}
    const existing = new Set(stores.config.harnesses?.filter(h => edits[h.id] !== null).map(h => h.id))
    const builtinHarnesses = Object.keys(createHarnesses()).filter(id => !(existing.has(id) && (id === 'antigravity' || optionalAcp(id))))
    try {
      await patchRuntimeConfig(stores, input, actor(request, stores), {
        builtinHarnesses,
        pluginHarnesses: Object.keys(runtime?.harnesses ?? {}).filter(id => !builtinHarnesses.includes(id) && !stores.config.harnesses?.some(h => h.id === id)),
        protocols: Object.values(stores.config.providers ?? {}).flatMap(providerProtocols).filter(protocol => Object.values(runtime?.harnesses ?? {}).some(h => h.capabilities?.providerProtocols?.includes(protocol))),
        acpPresets: ACP_PRESETS.map(p => p.id), providerPresets: Object.keys(PROVIDER_PRESETS),
        prepare: async config => {
          assertProfilesKeepHarnesses(runtime, config, builtinHarnesses)
          if (options.prepareRuntime) return options.prepareRuntime(stores, config)
          const normalized = withProviderPresets(config)
          const harnesses = createHarnesses({ config: normalized, projectDir: stores.projectDir })
          for (const [id, harness] of Object.entries(runtime?.harnesses ?? {})) {
            if (!builtinHarnesses.includes(id) && !stores.config.harnesses?.some(h => h.id === id)) harnesses[id] = harness
          }
          try {
            const { system, scheduling } = readRuntimeConfig(config, presets)
            for (const selector of [...Object.values(config.roles ?? {}), ...Object.values(system), ...(scheduling.harness ? [scheduling.harness] : [])]) validateHarnessSelector(selector, normalized, harnesses, options.bridge)
          } catch { throw new RuntimeConfigError(400, 'roles/system/scheduling：harness 与模型或 provider 协议不兼容；请检查选择的能力后重试') }
          return () => {}
        },
      })
      if (input.harnesses || input.harnessOverrides) clearHarnessAvailability(stores.projectDir)
      return view(stores.config)
    } catch (error) {
      if (error instanceof RuntimeConfigError) throw new HttpError(error.status, createRedactor(collectSecrets(undefined, stores.config.providers))(error.message))
      throw error
    }
  })
  add('POST', '/api/space/runtime/test', async ({ stores, request }) => {
    authorize(request, stores, 'owner')
    const input = await body(request)
    return testRuntime(stores.config, input as unknown as RuntimeTestRequest,
      async () => (await options.resolveRuntime?.(stores))?.harnesses ?? createHarnesses({ config: stores.config, projectDir: stores.projectDir }), options.bridge, options.catalogFetch, stores.projectDir)
  })
  // Hub 这台机器上的 agent：状态、一键安装、给某个 agent 填密钥（docs/design/42）
  const adapters = async (stores: ProjectStores) => (await options.resolveRuntime?.(stores))?.harnesses ?? createHarnesses({ config: stores.config, projectDir: stores.projectDir })
  add('GET', '/api/space/runtime/agents', async ({ stores }) => listAgentSetup(stores, await adapters(stores)))
  add('GET', '/api/space/runtime/agents/jobs/:id', ({ params }) => {
    const job = agentInstallJob(params.id!)
    if (!job) throw new HttpError(404, '安装任务不存在（Hub 重启后记录会清空）')
    return job
  })
  add('POST', '/api/space/runtime/agents/:harness/install', async ({ stores, request, params }) => {
    authorize(request, stores, 'owner', '在 Hub 上安装 agent')
    const reason = text((await body(request, true)).reason, 'reason（安装原因）')
    if (!setupSpecOf(stores, params.harness!)) throw new HttpError(404, `${params.harness} 没有安装配方`)
    await auditSpace(stores, actor(request, stores), reason, JSON.stringify({ agent: params.harness, operation: 'install' }))
    try { return await startAgentInstall(stores, params.harness!) }
    catch (error) { throw new HttpError(409, (error as Error).message) }
  })
  for (const method of ['PUT', 'DELETE']) add(method, '/api/space/runtime/agents/:harness/keys/:env', async ({ stores, request, params }) => {
    authorize(request, stores, 'owner', '给 agent 配置密钥')
    const found = setupSpecOf(stores, params.harness!)
    if (!found?.spec.keys?.some(key => key.env === params.env)) throw new HttpError(404, `${params.harness} 不接受密钥 ${params.env}`)
    const input = await body(request, true)
    const reason = text(input.reason, 'reason（修改原因）')
    const value = method === 'PUT' ? text(input.value, 'value') : null
    const name = agentSecretName(found.key, params.env!)
    return systemWrite(stores.projectDir, ['.meshonal/space-events.jsonl*'], async () => {
      await auditSpace(stores, actor(request, stores), reason, JSON.stringify({ agent: params.harness, name, operation: method }))
      const status = await setLocalSecret(name, value)
      // 填了密钥就该重新探测"自带账号是否就绪"（例如 DeepSeek 的 MISSING_CREDENTIAL）
      clearHarnessAvailability(stores.projectDir)
      return status
    })
  })
  for (const method of ['PUT', 'DELETE']) add(method, '/api/secrets/:name', async ({ stores, request, params }) => {
    authorize(request, stores, 'owner')
    try { assertSecretName(params.name!) } catch (error) { throw new HttpError(400, (error as Error).message) }
    const input = await body(request, true)
    const reason = text(input.reason, 'reason（修改原因）')
    const value = method === 'PUT' ? text(input.value, 'value') : null
    return systemWrite(stores.projectDir, ['.meshonal/space-events.jsonl*'], async () => {
      await auditSpace(stores, actor(request, stores), reason, JSON.stringify({ name: params.name!, operation: method }))
      return setLocalSecret(params.name!, value)
    })
  })
}
