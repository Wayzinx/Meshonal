import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { inside } from './worker-path.js'

type Section = Map<string, string>
const invalid = () => new Error('无法安全读取设备 Codex 的服务配置，请检查 config.toml 的 model_provider 和 base_url。未向默认地址发送请求。')

// Link 没有 TOML 运行时依赖。只读取路由和工具预算相关的单行标量，不转发原始表、插件、命令或任意环境变量。
function routingSections(source: string) {
  const root: Section = new Map()
  const sections = new Map<string, Section>([['', root]])
  let section: Section | undefined = root
  let block = ''
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    if (block) {
      if (line.includes(block)) block = ''
      continue
    }
    if (!line || line.startsWith('#')) continue
    const multiline = line.match(/^[^=]+=\s*("""|''')/)
    if (multiline) {
      if (section && /^(?:model_provider|profile|openai_base_url|base_url)\s*=/.test(line)) throw invalid()
      if (!line.slice(multiline[0].length).includes(multiline[1]!)) block = multiline[1]!
      continue
    }
    if (line.startsWith('[')) {
      const header = line.match(/^\[\s*(profiles|model_providers)\s*\.\s*(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')\s*\]\s*(?:#.*)?$/)
      section = undefined
      if (header) {
        const name = header[1] + '.' + (header[2] ?? header[3] ?? header[4])
        if (sections.has(name)) throw invalid()
        section = new Map()
        sections.set(name, section)
      }
      continue
    }
    if (!section) continue
    const field = line.match(/^["']?(tool_output_token_limit|model_provider|profile|model|openai_base_url|base_url|wire_api|env_key|requires_openai_auth|supports_websockets|experimental_bearer_token|http_headers|env_http_headers|query_params)["']?\s*=\s*(.*)$/)
    if (!field) continue
    const key = field[1]!
    if (key === 'tool_output_token_limit') {
      const number = field[2]!.match(/^([1-9](?:_?\d)*)\s*(?:#.*)?$/)?.[1]
      const limit = Number(number?.replaceAll('_', ''))
      if (Number.isSafeInteger(limit)) section.set(key, String(limit))
      continue
    }
    const scalar = field[2]!.match(/^(?:"([^"\\]*)"|'([^']*)'|(true|false))\s*(?:#.*)?$/)
    if (section.has(key)) throw invalid()
    section.set(key, scalar?.[1] ?? scalar?.[2] ?? scalar?.[3] ?? '')
  }
  return { root, sections }
}

function endpoint(value: string) {
  let url: URL
  try { url = new URL(value) } catch { throw invalid() }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash ||
    /[\s\\]|sk-[a-z0-9_-]{12,}/i.test(value)) throw invalid()
  return value
}

export function codexProviderArgs(source: string, selectedModel?: string) {
  const { root, sections } = routingSections(source)
  const profile = root.has('profile') ? sections.get('profiles.' + root.get('profile')) : undefined
  if (root.has('profile') && !profile) throw invalid()
  const get = (key: string) => profile?.get(key) ?? root.get(key)
  const id = get('model_provider') ?? 'openai'
  const base = get('openai_base_url')
  const args: string[] = []
  const config = (key: string, value: string | boolean) => args.push('-c', key + '=' + JSON.stringify(value))
  const limit = get('tool_output_token_limit')
  if (limit) args.push('-c', 'tool_output_token_limit=' + limit)
  if (id === 'openai') {
    if (base === undefined) return args
    config('openai_base_url', endpoint(base))
  } else {
    if (!/^[\w-]{1,100}$/.test(id)) throw invalid()
    const prefix = 'model_providers.' + id
    const provider = sections.get(prefix)
    if (!provider?.get('base_url')) throw invalid()
    if (['experimental_bearer_token', 'http_headers', 'env_http_headers', 'query_params'].some(key => provider.has(key))) {
      throw new Error('当前 Codex 服务含自定义认证或请求参数，设备隔离模式不转发这些字段。请使用设备登录或 OPENAI_API_KEY。')
    }
    if (provider.has('wire_api') && provider.get('wire_api') !== 'responses') throw invalid()
    config('model_provider', id)
    config(prefix + '.name', id)
    config(prefix + '.base_url', endpoint(provider.get('base_url')!))
    config(prefix + '.wire_api', 'responses')
    if (provider.has('env_key')) {
      if (provider.get('env_key') !== 'OPENAI_API_KEY') throw new Error('Codex 服务需要额外的密钥变量，请改用设备登录或配置 OPENAI_API_KEY。')
      config(prefix + '.env_key', 'OPENAI_API_KEY')
    }
    for (const key of ['requires_openai_auth', 'supports_websockets']) {
      const value = provider.get(key)
      if (value === undefined) continue
      if (value !== 'true' && value !== 'false') throw invalid()
      config(prefix + '.' + key, value === 'true')
    }
  }
  const model = get('model')
  if (!selectedModel && model && /^[\w./:-]{1,128}$/.test(model)) config('model', model)
  return args
}

export async function deviceCodexProvider(codexHome: string, cwd: string, model?: string) {
  const file = await realpath(join(codexHome, 'config.toml')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw invalid()
  })
  if (!file) return []
  if (inside(cwd, file)) throw invalid()
  return codexProviderArgs(await readFile(file, 'utf8'), model)
}

export function codexFailure(detail: string) {
  if (/\bconcurrency limit exceeded\b/i.test(detail)) {
    const code = /\b429\b/.test(detail) ? '（429）' : ''
    return `Codex 服务并发已达上限${code}。请等其他请求结束后再继续，重试前先查看已有进度。`
  }
  return /\binvalid_api_key\b|\b(?:incorrect|invalid) api key\b|\b401 unauthorized\b/i.test(detail)
    ? 'Codex 身份验证失败（401）。请在运行 Codex 的设备上核对 API 密钥和服务地址是否匹配，再重试。'
    : detail
}
