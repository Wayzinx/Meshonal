import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { text as readStream } from 'node:stream/consumers'
import { receiptMismatches, renderPrReceiptMarkdown, runReceipt, upsertPrReceipt, verifyPrReceiptBody } from '@meshonal/core'
import { cliActor } from '../actor.js'
import { expectPositionals, UsageError, type CliOptions, type ParsedCli } from '../args.js'
import { createPrinter } from '../output.js'
import { openStores } from '../project.js'

const PR = /^(?:\d+|https?:\/\/[^\s]+)$/

function gh(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('gh', args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) resolve(stdout)
      else if ((error as NodeJS.ErrnoException).code === 'ENOENT') reject(new Error('没有找到 gh 命令。不用 GitHub 时：verify 改用 --body <文件> --head <提交>，回执用 receipt show 打印后自己贴'))
      else reject(new Error(`gh 执行失败：${stderr.trim() || error.message}`))
    })
    child.stdin!.end(input)
  })
}

interface PullRequest { body: string; headRefOid: string; url: string }
async function pullRequest(pr: string): Promise<PullRequest> {
  if (!PR.test(pr)) throw new UsageError('--pr 要给 PR 号（在仓库目录里执行）或完整地址')
  return JSON.parse(await gh(['pr', 'view', pr, '--json', 'body,headRefOid,url'])) as PullRequest
}

async function show(runId: string, { project, head, json }: CliOptions): Promise<number> {
  const receipt = await runReceipt(await openStores(project), runId, head)
  const printer = createPrinter(json)
  if (json) printer.data(receipt)
  else printer.text(renderPrReceiptMarkdown(receipt))
  return 0
}

async function verify({ project, pr, body, head, json }: CliOptions): Promise<number> {
  if (pr ? body || head : !body || !head) throw new UsageError('receipt verify 用 --pr <号或地址>，或 --body <文件|-> 加 --head <提交>')
  const source = pr ? await pullRequest(pr) : { body: body === '-' ? await readStream(process.stdin) : await readFile(body!, 'utf8'), headRefOid: head! }
  const { receipt, reasons } = verifyPrReceiptBody(source.body, source.headRefOid)
  // 回执是一段文字，谁都能改；本机有这次运行的记录时逐项对，没有就说清楚只核对了什么
  const stores = receipt && await openStores(project).catch(() => undefined)
  const recorded = Boolean(receipt && stores && await stores.runs.get(receipt.runId))
  if (recorded) reasons.push(...await receiptMismatches(stores!, receipt!))
  const ok = reasons.length === 0
  const printer = createPrinter(json)
  if (json) printer.data({ ok, recorded, reasons, ...(receipt ? { receipt } : {}) })
  else {
    if (ok) printer.text(`${printer.colors.green('✔')} 回执对得上：提交 ${receipt!.head.slice(0, 7)}，${recorded ? '和本机的运行记录逐项一致' : '格式和提交号一致；本机没有这次运行的记录，数字没有核对'}`)
    for (const reason of reasons) printer.text(`${printer.colors.red('✘')} ${reason}`)
  }
  return ok ? 0 : 1
}

async function publish(runId: string, { project, pr, json }: CliOptions): Promise<number> {
  if (!pr) throw new UsageError('receipt publish <runId> --pr <号或地址>')
  const stores = await openStores(project)
  const { body, headRefOid, url } = await pullRequest(pr)
  const receipt = await runReceipt(stores, runId, headRefOid)
  await gh(['pr', 'edit', url, '--body-file', '-'], upsertPrReceipt(body, receipt))
  await stores.events.append(runId, { type: 'receipt.published', actor: cliActor(stores), data: { pr: url, head: receipt.head, tree: receipt.tree, patchId: receipt.patchId, verified: true } })
  const printer = createPrinter(json)
  if (json) printer.data({ pr: url, receipt })
  else printer.text(`${printer.colors.green('✔')} 回执已写进 ${url}（提交 ${receipt.head.slice(0, 7)}）`)
  return 0
}

export async function runReceiptCommand({ positionals: [sub, ...args], options }: ParsedCli): Promise<number> {
  switch (sub) {
    case 'show': return show(expectPositionals('receipt show', args, 1)[0]!, options)
    case 'verify': expectPositionals('receipt verify', args, 0); return verify(options)
    case 'publish': return publish(expectPositionals('receipt publish', args, 1)[0]!, options)
    default: throw new UsageError('receipt 子命令：show、verify、publish')
  }
}
