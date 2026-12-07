import { join } from 'node:path'
import { collectSecrets, createRedactor, resolveSecret, sha256, type CatalogList, type CatalogModel, type HarnessAdapter, type MeshonalConfig } from '@meshonal/core'
import { providerConfig, PROVIDER_PRESETS } from '@meshonal/harness'
import { ModelCache, modelDeadline } from './model-cache.js'
import { createModelsDev, enrichModel, modelKey, modelKind, modelMetadata, modelObject, reasoningDefaults, unionEfforts, type ModelsDevData } from './model-metadata.js'
import { listProviderModels } from './provider-request.js'

export interface ProviderModels { models: CatalogList; embeddings: CatalogModel[] }
interface Discovered { models: CatalogModel[]; embeddings: CatalogModel[] }
const validModels = (value: unknown): value is CatalogModel[] => Array.isArray(value) && value.every(v => {
  const row = modelObject(v)
  return typeof row.id === 'string' && typeof row.label === 'string' && ['discovered', 'preset', 'manual', 'harness'].includes(String(row.origin))
})
const validProvider = (value: unknown): value is Discovered => validModels(modelObject(value).models) && validModels(modelObject(value).embeddings)

function manualModels(config: MeshonalConfig, providerId: string): Discovered {
  const result: Discovered = { models: [], embeddings: [] }
  for (const [alias, model] of Object.entries(config.models ?? {})) {
    if (model.provider !== providerId) continue
    const kind = modelKind(model, model.id)
    if (kind === 'other') continue
    result[kind === 'embedding' ? 'embeddings' : 'models'].push({ id: model.id, label: model.label ?? model.id,
      ...modelMetadata(model), origin: 'manual', alias })
  }
  return result
}

function mergeModels(...groups: CatalogModel[][]): CatalogModel[] {
  const models = new Map<string, CatalogModel>()
  for (const group of groups) for (const model of group) {
    const old = models.get(model.id)
    models.set(model.id, { ...old, ...model, label: model.label === model.id ? old?.label ?? model.id : model.label })
  }
  return [...models.values()]
}

export class ModelCatalog {
  private readonly providers = new Map<string, ModelCache<Discovered>>()
  private readonly harnesses = new Map<string, ModelCache<CatalogModel[]>>()
  /**
   * 各 harness 自带列表报过的推理档（按 modelKey，多个 harness 取并集）。网关列出的模型不带推理元数据，
   * 同名模型借这里的档位，不再一律猜低 / 中 / 高；推理强度随请求发给模型，档位是模型的属性，不分 harness。
   */
  private readonly known = new Map<string, Pick<CatalogModel, 'efforts' | 'defaultEffort'>>()
  readonly metadata: ReturnType<typeof createModelsDev>

  constructor(private readonly meshonalDir: string, private readonly fetcher: typeof fetch = fetch, private readonly now: () => number = Date.now) {
    this.metadata = createModelsDev(meshonalDir, fetcher, now)
  }

  fallback(config: MeshonalConfig, id: string, error?: string): ProviderModels {
    const provider = providerConfig(id, config.providers![id]!)
    const presetId = provider.preset ?? id
    const preset = Object.hasOwn(PROVIDER_PRESETS, presetId) ? PROVIDER_PRESETS[presetId as keyof typeof PROVIDER_PRESETS] : undefined
    const models: CatalogModel[] = (preset?.models ?? []).map(id => ({ id, label: id, origin: 'preset' }))
    const manual = manualModels(config, id)
    return { models: { models: mergeModels(models, manual.models), source: 'preset', ...(error ? { error } : {}) }, embeddings: manual.embeddings }
  }

  async provider(config: MeshonalConfig, id: string, refresh = false): Promise<ProviderModels> {
    const provider = providerConfig(id, config.providers![id]!)
    const redact = createRedactor(collectSecrets(undefined, config.providers))
    const safe = <T>(value: T): T => JSON.parse(redact(JSON.stringify(value))) as T
    const fallback = this.fallback(config, id)
    if (provider.apiKeyEnv && !resolveSecret(provider.apiKeyEnv)) return safe(this.fallback(config, id, `缺少密钥 ${provider.apiKeyEnv}`))
    let cache = this.providers.get(id)
    if (!cache) {
      cache = new ModelCache(join(this.meshonalDir, 'cache/models', `${encodeURIComponent(id)}.json`), validProvider, this.now)
      this.providers.set(id, cache)
    }
    const result = await cache.get(sha256(JSON.stringify([provider.baseURL, provider.protocol])), async previous => {
      const result: Discovered = { models: [], embeddings: [] }
      try {
        for (const value of await listProviderModels(provider, this.fetcher)) {
          const row = modelObject(value)
          const rawId = provider.protocol === 'gemini' ? row.name : row.id
          if (typeof rawId !== 'string' || !rawId.trim()) throw new Error('列模型响应缺少模型 ID')
          const id = provider.protocol === 'gemini' ? rawId.replace(/^models\//, '') : rawId
          const kind = modelKind(row, id)
          if (kind === 'other') continue
          const metadata = modelMetadata(row)
          if (provider.protocol === 'gemini' && !row.displayName) delete metadata.label
          result[kind === 'embedding' ? 'embeddings' : 'models'].push({ id, label: id, ...metadata, origin: 'discovered' })
        }
        for (const key of ['models', 'embeddings'] as const) {
          result[key] = mergeModels(result[key])
          const ids = new Set(result[key].map(model => model.id))
          for (const model of previous?.[key] ?? []) if (!ids.has(model.id)) result[key].push({ ...model, deprecated: true })
        }
        return safe(result)
      } catch (error) { throw new Error(redact(error instanceof Error ? error.message : '获取模型失败').replace(/\s+/g, ' ')) }
    }, refresh)
    if (!result.value) return safe({ ...fallback, models: { ...fallback.models, error: result.error } })
    const manual = manualModels(config, id)
    const { value, ...status } = result
    // 列成功就以上游为准：预设里写死的名字多半已过期，只在列不出来时兜底
    return safe({ models: { ...status, models: mergeModels(value.models, manual.models) },
      embeddings: mergeModels(value.embeddings, manual.embeddings) })
  }

  enrich(config: MeshonalConfig, id: string, result: ProviderModels, data?: ModelsDevData): ProviderModels {
    const provider = providerConfig(id, config.providers![id]!)
    const manual = manualModels(config, id)
    const enrich = (models: CatalogModel[], overrides: CatalogModel[]) => models.map(model => {
      const override = overrides.find(m => m.id === model.id)
      const fields = override ? modelMetadata(config.models![override.alias!]!) : {}
      const known = model.efforts?.length ? undefined : this.known.get(modelKey(model.id))
      return reasoningDefaults({ ...enrichModel(known ? { ...model, reasoning: true, ...known } : model, provider, id, data), ...fields })
    })
    return { models: { ...result.models, models: enrich(result.models.models, manual.models) }, embeddings: enrich(result.embeddings, manual.embeddings) }
  }

  async harness(config: MeshonalConfig, harness: HarnessAdapter, refresh = false, cachedOnly = false): Promise<CatalogList> {
    if (!harness.listModels) return { models: [], source: 'preset', error: '此 harness 未提供自带模型列表' }
    const override = config.harnessOverrides?.[harness.id]
    if (override?.disabled) return { models: [], source: 'preset', error: '本空间已停用' }
    const custom = config.harnesses?.find(h => h.id === harness.id)
    const redact = createRedactor(collectSecrets({ prompt: '', cwd: '', env: { ...custom?.env, ...override?.env } }, config.providers))
    let cache = this.harnesses.get(harness.id)
    if (!cache) {
      cache = new ModelCache(join(this.meshonalDir, 'cache/harness-models', `${encodeURIComponent(harness.id)}.json`), (value): value is CatalogModel[] => validModels(value) && value.length > 0, this.now)
      this.harnesses.set(harness.id, cache)
    }
    const fingerprint = sha256(JSON.stringify([harness.id, override?.command, override?.env, custom]))
    if (cachedOnly) {
      const cached = await cache.read(fingerprint)
      return cached?.value ? { models: cached.value, source: 'cache', fetchedAt: cached.fetchedAt } : { models: [], source: 'preset' }
    }
    const result = await cache.get(fingerprint, async () => {
      let models: CatalogModel[]
      try { models = JSON.parse(redact(JSON.stringify(await modelDeadline(() => harness.listModels!(), 20_000)))) as CatalogModel[] }
      catch (error) { throw new Error(redact(error instanceof Error ? error.message : '获取自带模型失败').replace(/\s+/g, ' ')) }
      // 没有目录不等于没登录；不要长时间缓存空列表，设备配置变化后应能重新发现。
      if (!models.length) throw new Error(`${harness.displayName} 未返回模型列表；可以使用设备默认模型，或稍后刷新`)
      return models
    }, refresh)
    const { value, ...status } = result
    for (const model of value ?? []) if (model.efforts?.length) this.learn(model)
    return JSON.parse(redact(JSON.stringify({ ...status, models: value ?? [] }))) as CatalogList
  }

  private learn(model: CatalogModel): void {
    const key = modelKey(model.id)
    const seen = this.known.get(key)
    this.known.set(key, { efforts: unionEfforts(seen?.efforts ?? [], model.efforts!), defaultEffort: seen?.defaultEffort ?? model.defaultEffort })
  }
}
