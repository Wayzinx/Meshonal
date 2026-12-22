import { projectCommands } from '@meshonal/server'
import type { AttentionItem, AttentionTickResult, QualityStatus } from '@meshonal/core'
import { executeCommand } from '../execute-command.js'
import { expectPositionals, UsageError, type ParsedCli } from '../args.js'
import { loadRuntime, openStores } from '../project.js'
import { createPrinter } from '../output.js'
import { resumeAfterAnswer } from './serve.js'
import { answerLead } from '../lead.js'

export async function runQualityCommand(cli: ParsedCli): Promise<number> {
  expectPositionals(cli.command!, cli.positionals, 1)
  const sub = cli.positionals[0]!
  if (cli.command === 'quality' ? !['sync', 'verify', 'repair'].includes(sub) : sub !== 'tick') throw new UsageError('quality sync|verify|repair；attention tick')
  if (sub === 'repair' && !cli.options.reason?.trim()) throw new UsageError('quality repair 必须提供 --reason，说明修复锚点的原因')
  const stores = await openStores(cli.options.project)
  const result = await executeCommand<QualityStatus | AttentionTickResult & { met: AttentionItem[] }>(stores, projectCommands(stores), `${cli.command}.${sub}`, sub === 'sync' ? { runId: cli.options.req } : {}, cli.options.reason)
  if ('resume' in result && !cli.options.noResume) {
    const handedBack = result.resume.length ? (await stores.attention.list()).filter(item => item.handedBack && result.resume.includes(item.runId)) : []
    // 一次续跑会接上这个运行里所有已回答的待办
    const items = new Map([...handedBack, ...result.met].map(item => [item.runId, item]))
    const context = items.size ? await loadRuntime(cli.options.project) : undefined
    for (const item of items.values()) if (!await answerLead(context!, item)) await resumeAfterAnswer(context!, item)
  }
  const printer = createPrinter(cli.options.json)
  if (cli.options.json) printer.data(result)
  else printer.text(JSON.stringify(result, null, 2))
  return 'ok' in result && !result.ok ? 1 : 0
}
