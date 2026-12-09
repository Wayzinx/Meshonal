import { resolve } from 'node:path'
import { readSetupCodeFile } from '@meshonal/server'
import { UsageError, type ParsedCli } from '../args.js'
import { createPrinter } from '../output.js'
import { openStores } from '../project.js'

const loopbackHost = (url: string) => /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/i.test(new URL(url).hostname)

async function requestLocalCode(hub: string): Promise<{ code: string; url: string }> {
  const base = hub.replace(/\/+$/, '')
  const response = await fetch(`${base}/api/auth/setup/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const data = (await response.json().catch(() => ({}))) as { code?: string; origin?: string; error?: string }
  if (!response.ok || !data.code) throw new Error(data.error ?? `Hub 返回 HTTP ${response.status}`)
  return { code: data.code, url: `${data.origin ?? base}/login/setup` }
}

async function resolveIdentityRoot(options: ParsedCli['options']): Promise<string | undefined> {
  if (options.spaces) return resolve(options.spaces, '.meshonal-identity')
  try {
    const stores = await openStores(options.project)
    return resolve(stores.meshonalDir, 'runs', '.identity')
  } catch {
    return undefined
  }
}

export async function runAuthCommand(cli: ParsedCli): Promise<number> {
  const [sub, ...rest] = cli.positionals
  if (sub !== 'setup-code' || rest.length > 0) {
    throw new UsageError('用法：meshonal auth setup-code [--project <目录> | --spaces <目录>] [--hub <url>] [--rotate] [--json]')
  }
  const printer = createPrinter(cli.options.json)
  const hub = (cli.options.hub ?? 'http://127.0.0.1:4870').replace(/\/+$/, '')

  if (!cli.options.rotate && !cli.options.hub) {
    const root = await resolveIdentityRoot(cli.options)
    const saved = root ? await readSetupCodeFile(root) : undefined
    if (saved) {
      if (cli.options.json) printer.data({ code: saved.code, url: saved.url, pid: saved.pid })
      else {
        printer.text([
          `${printer.colors.green('✔')} 当前运行中 Hub 的首次配置码（仅管理员使用）：`,
          '',
          `  配置页：${saved.url}`,
          `  配置码：${saved.code}`,
        ].join('\n'))
      }
      return 0
    }
  }

  if (!loopbackHost(hub)) {
    throw new UsageError('远端 Hub 不能通过 HTTP 拉取配置码，请登录 Hub 宿主机运行 meshonal auth setup-code --spaces <目录>')
  }
  const generated = await requestLocalCode(hub)
  if (cli.options.json) {
    printer.data(generated)
  } else {
    printer.text([
      `${printer.colors.green('✔')} 已生成一次性配置码（仅管理员使用）：`,
      '',
      `  配置页：${generated.url}`,
      `  配置码：${generated.code}`,
    ].join('\n'))
  }
  return 0
}
