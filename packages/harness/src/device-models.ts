import type { CatalogModel } from '@meshonal/core'

// 同一个 CLI 在 Hub 和 Link 上的模型 ID 必须能原样传回 --model；不从帮助或诊断文字猜 ID。
export function deviceCatalogCommand(id: string): { args: string[]; acp?: boolean } | undefined {
  switch (id) {
    case 'cursor-agent': case 'pi': return { args: ['--list-models'] }
    case 'opencode': return { args: ['models'] }
    case 'gemini-cli': case 'qwen-code': return { args: ['--acp'], acp: true }
    case 'kimi-cli': return { args: ['acp'], acp: true }
    default: return undefined
  }
}

export function parseDeviceModels(id: string, output: string): CatalogModel[] {
  const models = new Map<string, CatalogModel>()
  const add = (id: string, label = id) => {
    if (/^[\w][\w./:-]{0,127}$/.test(id)) models.set(id, { id, label, origin: 'harness' })
  }
  let columns = 0
  for (const line of output.trim().split(/\r?\n/).map(l => l.trim())) {
    if (id === 'cursor-agent') {
      const match = /^(\S+)\s+-\s+(.+)$/.exec(line)
      if (match) add(match[1]!, match[2]!)
    } else if (id === 'pi') {
      const fields = line.split(/\s+/)
      if (/^provider\s+model\s+/i.test(line)) columns = fields.length
      else if (columns && fields.length === columns && /^\d+(\.\d+)?[kmg]?$/i.test(fields[2]!)) add(`${fields[0]}/${fields[1]}`)
      else if (/^[\w.-]+[:/]\S+$/.test(line)) add(line.replace(/^([\w.-]+):/, '$1/'))
    } else if (id === 'opencode' && /^[\w.-]+\/\S+$/.test(line)) add(line)
  }
  return [...models.values()]
}
