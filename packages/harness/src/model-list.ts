import type { CatalogModel, Effort } from '@meshonal/core'
import { execFile } from 'node:child_process'
import { object } from './parse.js'

const efforts: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const effort = (value: unknown): Effort | undefined => efforts.includes(value as Effort) ? value as Effort : undefined

/** codex / TRAE CLI 的 `debug models`：Codex 输出 { models: [...] }，TRAE CLI 直接输出数组，行格式相同。 */
export function parseCodexModels(output: string): CatalogModel[] {
  const parsed: unknown = JSON.parse(output)
  const rows = Array.isArray(parsed) ? parsed : object(parsed).models
  if (!Array.isArray(rows)) throw new Error('Codex 模型列表缺少 models 数组')
  return rows.flatMap(value => {
    const row = object(value)
    if (row.visibility !== 'list') return []
    if (typeof row.slug !== 'string' || !row.slug.trim()) throw new Error('Codex 模型列表缺少 slug')
    const levels = Array.isArray(row.supported_reasoning_levels)
      ? [...new Set(row.supported_reasoning_levels.map(v => effort(object(v).effort)).filter((v): v is Effort => !!v))] : []
    const selected = effort(row.default_reasoning_level)
    return [{ id: row.slug, label: typeof row.display_name === 'string' ? row.display_name : row.slug,
      ...(typeof row.context_window === 'number' && row.context_window > 0 ? { contextWindow: row.context_window } : {}),
      ...(levels.length ? { reasoning: true, efforts: levels, ...(selected && levels.includes(selected) ? { defaultEffort: selected } : {}) } : {}), origin: 'harness' as const }]
  })
}

/**
 * ACP 会话建好后报的可选模型：优先读 configOptions 里 category=model 的下拉（分组的摊平），
 * 思考档取 category=thought_level 里认得的档位；老版本只有 models.availableModels 时退回它。
 */
export function parseAcpSessionModels(session: unknown): CatalogModel[] {
  const root = object(session)
  const options = Array.isArray(root.configOptions) ? root.configOptions.map(object) : []
  const choices = (category: string) => {
    const option = options.find(item => item.category === category && item.type === 'select')
    if (!option || !Array.isArray(option.options)) return { values: [] as Array<Record<string, unknown>>, current: undefined }
    const values = option.options.flatMap(value => {
      const item = object(value)
      return Array.isArray(item.options) ? item.options.map(object) : [item]
    }).filter(item => typeof item.value === 'string' && item.value.trim())
    return { values, current: option.currentValue }
  }
  const models = choices('model')
  const levels = choices('thought_level')
  const supported = [...new Set(levels.values.map(item => effort(item.value)).filter((v): v is Effort => !!v))]
  const selected = effort(levels.current)
  const reasoning = supported.length ? { reasoning: true, efforts: supported, ...(selected && supported.includes(selected) ? { defaultEffort: selected } : {}) } : {}
  if (models.values.length) {
    return models.values.map(item => ({ id: String(item.value), label: typeof item.name === 'string' && item.name ? item.name : String(item.value), ...reasoning, origin: 'harness' as const }))
  }
  const legacy = object(root.models).availableModels
  if (!Array.isArray(legacy)) return []
  return legacy.map(object).filter(item => typeof item.modelId === 'string' && item.modelId.trim())
    .map(item => ({ id: String(item.modelId), label: typeof item.name === 'string' && item.name ? item.name : String(item.modelId), ...reasoning, origin: 'harness' as const }))
}

export function parseTraeModels(output: string): CatalogModel[] {
  const lines = output.trim().split(/\r?\n/)
  // 本机 models 输出为每行一个 ID；拒绝标题、表格或诊断文本，避免把它们当模型。
  if (!lines.length || lines.some(line => !/^[\w][\w./:-]*$/.test(line))) throw new Error('TRAE 模型列表格式不正确')
  return [...new Set(lines)].map(id => ({ id, label: id, origin: 'harness' }))
}

export async function listCodexFamilyModels(id: 'codex' | 'trae', list: (args: string[]) => Promise<string>): Promise<CatalogModel[]> {
  if (id === 'codex') return parseCodexModels(await list(['debug', 'models']))
  // TRAE CLI 新版会报告思考档位；旧版或空目录再尝试逐行 ID 接口。两者都空不能推断账号状态。
  try {
    const models = parseCodexModels(await list(['debug', 'models']))
    if (models.length) return models
  } catch { /* 旧版不支持 debug models。 */ }
  const output = await list(['models'])
  return output.trim() ? parseTraeModels(output) : []
}

/** 只读一次命令输出、只看退出码：runProcess 会把输出里的 overloaded / sign in / timeout 当报错，而 claude --help、codex 模型说明里正好有这些词。 */
export function listCliModels(bin: string, args: string[], env?: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: { ...process.env, ...env }, timeout: 20_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      const detail = String(stderr).trim().split(/\r?\n/).slice(-2).join(' ') || error.message
      reject(new Error(`列出自带模型失败：${detail}`))
    }).stdin?.end()
  })
}

export async function listClaudeModels(command: string[], env?: Record<string, string>): Promise<CatalogModel[]> {
  const help = await listCliModels(command[0]!, [...command.slice(1), '--help'], env)
  const supportsEffort = /(?:^|\s)--effort(?:\s|=)/m.test(help)
  return ['opus', 'sonnet', 'haiku'].map(id => ({ id,
    label: `${id[0]!.toUpperCase()}${id.slice(1)}（订阅默认最新）`, origin: 'harness',
    ...(supportsEffort ? { reasoning: true, efforts: [...efforts], defaultEffort: 'high' } : {}) }))
}
