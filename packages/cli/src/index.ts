#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseCliArgs, expectPositionals, parsePositiveInt, HELP, UsageError, type ParsedCli } from './args.js'
import { createPrinter } from './output.js'
import { registerEvalCommands, type EvalCliRegister } from './commands/eval.js'
import { registerDefectCommands } from './commands/defect.js'
import { runQualityCommand } from './commands/quality.js'
import { runM3Command } from './commands/m3.js'
import { runInit } from './commands/init.js'
import { runReqList, runReqNew, runReqEdit, runReqCreateCommand, type CrudCliOptions } from './commands/req.js'
import { runWsGet, runWsList, runWsLog, runWsPut, runWsWithdraw } from './commands/ws.js'
import { runWorkflow, resumeWorkflow } from './commands/run.js'
import { runAnswer } from './commands/answer.js'
import { runStatus, runTrace } from './commands/status.js'
import { runAuditVerify } from './commands/audit.js'
import { runReceiptCommand } from './commands/receipt.js'
import { runRunsCompact } from './commands/runs.js'
import { runStewardCommand } from './commands/steward.js'
import { runKbQuery, runKbCommand, type KbCliOptions } from './commands/kb.js'
import { runSpaceCommand, runSpaceServer } from './commands/space.js'
import { runServe } from './commands/serve.js'
import { runCatalog, runDoctor } from './commands/catalog.js'
import { runWorkerCommand } from './worker.js'
import { runLinkCommand } from './link.js'
import { runAuthCommand } from './commands/auth.js'
import { runMobileCommand } from './commands/mobile.js'

export { knowledgeFromConfig } from './knowledge.js'

const registered = new Map<string, Parameters<EvalCliRegister>[1]>()
const register: EvalCliRegister = (command, handler) => { registered.set(command, handler) }
registerEvalCommands(register)
registerDefectCommands(register)

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let cli: ParsedCli
  try {
    cli = parseCliArgs(argv)
  } catch (error) {
    return fail(error, argv.includes('--json'))
  }
  if (cli.options.help || cli.command === undefined) {
    process.stdout.write(`${HELP}\n`)
    return cli.command === undefined && !cli.options.help ? 1 : 0
  }
  try {
    return await dispatch(cli)
  } catch (error) {
    return fail(error, cli.options.json)
  }
}

async function dispatch(cli: ParsedCli): Promise<number> {
  const { command, positionals: args, options } = cli
  const handler = command && registered.get(command)
  if (handler) return handler(cli)
  switch (command) {
    case 'wechat': {
      if (args.length !== 1 || args[0] !== 'listen' || !options.project || !options.config || !options.by) {
        throw new UsageError('用法：meshonal wechat listen --project <空间目录> --by <成员ID> --config <腾讯微信账号文件>')
      }
      const { listenWeChat } = await import('@meshonal/server')
      const controller = new AbortController()
      const stop = () => controller.abort()
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      try {
        await listenWeChat(options.project, options.by, options.config, controller.signal, (message) => process.stderr.write(message + '\n'))
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
      return 0
    }
    case 'worker':
      return runWorkerCommand(cli)
    case 'link':
      return runLinkCommand(cli)
    case 'auth':
      return runAuthCommand(cli)
    case 'mobile':
      return runMobileCommand(cli)
    case 'quality':
    case 'attention':
      return runQualityCommand(cli)
    case 'cmd':
      return args[0] === 'requirement.create' ? runReqCreateCommand(cli) : runM3Command(cli)
    case 'route':
    case 'lessons':
    case 'review':
      return runM3Command(cli)
    case 'space':
    case 'repo':
    case 'skill':
    case 'member':
    case 'workflow':
    case 'chat':
      return runSpaceCommand(cli)
    case 'doctor':
      expectPositionals('doctor', args, 0, 0)
      return runDoctor(options.project, options.json)
    case 'harness':
    case 'models':
      if (args[0] !== 'ls') throw new UsageError(`${command} 子命令：ls`)
      expectPositionals(`${command} ls`, args.slice(1), 0, 0)
      await runCatalog(options.project, command, options.json)
      return 0
    case 'init':
      expectPositionals('init', args, 0, 1)
      await runInit(options.project, { name: options.name, json: options.json, layout: options.layout }, args[0])
      return 0
    case 'req': {
      const sub = args[0]
      if (sub === 'new') {
        expectPositionals('req new', args.slice(1), 1, 1)
        await runReqNew(options.project, args[1]!, options)
        return 0
      }
      if (sub === 'ls') {
        expectPositionals('req ls', args.slice(1), 0, 0)
        await runReqList(options.project, options.json)
        return 0
      }
      return runReqEdit(cli)
    }
    case 'ws': {
      const sub = args[0]
      if (sub === 'put') {
        const [, ...rest] = args
        expectPositionals('ws put', rest, 3, 3)
        await runWsPut(options.project, rest[0]!, rest[1]!, rest[2]!, options)
        return 0
      }
      if (sub === 'get') {
        const [, ...rest] = args
        expectPositionals('ws get', rest, 2, 2)
        const version = options.version === undefined ? undefined : parsePositiveInt(options.version, '--version')
        await runWsGet(options.project, rest[0]!, rest[1]!, { version, json: options.json })
        return 0
      }
      if (sub === 'ls') {
        const [, ...rest] = args
        expectPositionals('ws ls', rest, 1, 1)
        await runWsList(options.project, rest[0]!, options.json)
        return 0
      }
      if (sub === 'log') {
        const [, ...rest] = args
        expectPositionals('ws log', rest, 2, 2)
        await runWsLog(options.project, rest[0]!, rest[1]!, options.json)
        return 0
      }
      if (sub === 'withdraw') {
        const [, ...rest] = args
        expectPositionals('ws withdraw', rest, 1)
        await runWsWithdraw(options.project, rest[0]!, options)
        return 0
      }
      throw new UsageError('ws 子命令：put | get | ls | log | withdraw')
    }
    case 'run':
      expectPositionals('run', args, 1, 1)
      return runWorkflow(cli)
    case 'retry':
      expectPositionals('retry', args, 1, 1)
      return resumeWorkflow(cli)
    case 'resume':
      expectPositionals('resume', args, 1, 1)
      return resumeWorkflow(cli)
    case 'answer':
      expectPositionals('answer', args, 1, 1)
      return runAnswer(cli)
    case 'status':
      expectPositionals('status', args, 0, 0)
      await runStatus(options.project, options.req, options.json)
      return 0
    case 'trace':
      expectPositionals('trace', args, 1, 1)
      await runTrace(options.project, args[0]!, options.json)
      return 0
    case 'audit': {
      if (args[0] !== 'verify') throw new UsageError('audit 子命令：verify')
      expectPositionals('audit verify', args.slice(1), 1, 1)
      return await runAuditVerify(options.project, args[1]!, options.json) ? 0 : 1
    }
    case 'receipt':
      return runReceiptCommand(cli)
    case 'runs': {
      if (args[0] !== 'compact') throw new UsageError('runs 子命令：compact')
      expectPositionals('runs compact', args.slice(1), 1, 1)
      return runRunsCompact(args[1]!, options)
    }
    case 'steward':
      return runStewardCommand(cli)
    case 'kb': {
      const kbOptions = options as typeof options & KbCliOptions
      if (args[0] === 'query' && !kbOptions.base && kbOptions.top === undefined) {
        expectPositionals('kb query', args.slice(1), 1, 1)
        await runKbQuery(options.project, args[1]!, options.intent, options.json)
      } else await runKbCommand(options.project, args[0] ?? '', args.slice(1), kbOptions)
      return 0
    }
    case 'serve': {
      expectPositionals('serve', args, 0, 0)
      const port = options.port === undefined ? undefined : parsePositiveInt(options.port, '--port')
      if (port !== undefined && port > 65535) throw new UsageError('--port 必须在 1–65535 之间')
      await (options.spaces ? runSpaceServer : runServe)({ project: options.project, spaces: options.spaces, port, host: options.host, json: options.json })
      // 到这里该收尾的都收完了。剩下的只会是还没连上外网的请求：取消以后，底层的连接尝试还要挂到超时，不陪它等
      if (isEntry) setTimeout(() => process.exit(), 500).unref()
      return 0
    }
    default:
      throw new UsageError(`未知命令：${command}\n\n${HELP}`)
  }
}

function fail(error: unknown, json: boolean): number {
  const message = error instanceof Error ? error.message : String(error)
  const printer = createPrinter(json)
  if (json) printer.data({ error: message })
  else printer.warn(`${printer.colors.red('✘')} ${message}`)
  return error instanceof UsageError ? 2 : 1
}

// 只有直接执行入口时才跑 CLI；测试 import 本模块不能触发。
// 安装后的 bin 是符号链接：argv[1] 与 import.meta.url 必须解析真实路径再比。
function invokedDirectly(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}
const isEntry = invokedDirectly()
if (isEntry) {
  main().then((code) => { process.exitCode = code }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
