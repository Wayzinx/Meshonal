import { parseArgs } from 'node:util'

/** 参数错误：统一由 CLI 入口转成一行提示，不打印堆栈。 */
export class UsageError extends Error {}

export interface CliOptions {
  descFile?: string
  due?: string
  owner?: string
  template?: string
  from?: string
  parts?: string
  color?: string
  confirm?: string
  thread?: string
  space?: string
  hub?: string
  relink?: boolean
  rotate?: boolean
  tag?: string[]
  agent?: string[]
  /** Link 额外允许 Agent 工作的目录（docs/design/46 §6），可重复。 */
  dir?: string[]
  workspaceRoots?: string[]
  concurrency?: string
  worktree?: boolean
  hash?: string
  config?: string
  base?: string[]
  top?: number
  wait?: boolean
  force?: boolean
  off?: boolean
  start?: boolean
  dryRun?: boolean
  rule?: string[]
  by?: string
  workflow?: string
  target?: string
  defects?: boolean
  variant?: string[]
  node?: string[]
  repeats?: string
  judge?: string
  title?: string
  desc?: string
  severity?: string
  note?: string
  hint?: string
  tier?: string
  input?: string
  state?: string
  budgetTokens?: string
  budgetMinutes?: string
  project?: string
  json: boolean
  help: boolean
  name?: string
  link?: string
  links?: string[]
  ac?: string[]
  evidence?: string[]
  kind?: string
  reason?: string
  version?: string
  arg: string[]
  harness?: string
  mock?: string
  autoApprove: boolean
  approve: boolean
  reject: boolean
  answer?: string
  choice?: string
  noResume: boolean
  req?: string
  pr?: string
  /** 回执所在的正文文件，- 表示从 stdin 读。 */
  body?: string
  head?: string
  intent?: string
  port?: string
  host?: string
  spaces?: string
  layout?: string
  edits?: string
  branch?: string
  url?: string
  purpose?: string
  role?: string
}

export interface ParsedCli {
  command?: string
  positionals: string[]
  options: CliOptions
}

export const HELP = `用法：meshonal <命令> [选项]

命令：
  init [dir] [--name <n>] [--layout space|legacy]                       初始化项目并复制默认角色 / 流水线
  req new "<title>" [--link <url>]              创建需求
  req ls                                        列出需求
  ws put <REQ> <path> <file|-> [--kind input] [--reason <r>]
                                                写产物（author 为当前用户）
  ws get <REQ> <path> [--version n]             读产物
  ws ls <REQ>                                   列出产物
  ws log <REQ> <path>                           产物版本历史
  ws withdraw <path> --reason <原因> [--req <id>] 撤回当前产物，保留历史
  route <REQ> [--hint <text>] [--tier T1 --reason <text>]
  cmd ls | cmd <id> --input '<json>' [--reason <text>]
  lessons ls|show|retire|activate [id] [--reason <text>]
  review dispose <run> <node> <groupKey> --state resolved|dismissed|open --reason <text>
  run <workflowId|auto> --req <REQ> [--arg k=v]... [--harness <id>] [--mock <file>] [--auto-approve]
    [--budget-tokens N --budget-minutes N]
  retry <runId> [--node <id>]... [--reason <text>]
  resume <runId> [--auto-approve] [--harness <id>] [--mock <file>]
  answer <requestId> (--approve | --reject | --answer "<text>" | --choice <c> [--note "<备注>"]) [--no-resume]
  status [--req <REQ>]
  trace <REQ>
  audit verify <runId>
  receipt show <runId> [--head <提交>]          打印交付回执：交付校验通过、平台执行、提交内容就是被测内容才给
  receipt verify --pr <号|地址> | --body <文件|-> --head <提交>
                                                核对回执和提交、本机运行记录是否一致，对不上退出码 1
  receipt publish <runId> --pr <号|地址>        用 gh 写进 PR 正文（PR 最新提交必须是被测的）
  runs compact <runId> [--rule thinking_tokens|acp-thought-chunks]... [--dry-run] [--reason <r>]
                                                把噪声事件原样移进归档（seq / hash 不变），默认只去旧版 thinking_tokens
  kb query "<text>" [--intent <i>]
  harness ls                                    列出 harness、能力和可用性
  models ls                                     列出模型与密钥配置状态
  doctor                                        检查配置、插件和运行环境
  space ls [dir] [--spaces <dir>]
  repo add <id> <path> [--url <url>] [--branch main] | repo ls | repo sync [id]
  skill ls | skill add <dir>
  member ls | member add <id> [--name <n>] [--role member]
  workflow ls | workflow lint <id> | workflow show <id>
  workflow edit <id> --edits <json文件> | workflow revisions <id> | workflow rollback <id> <rev>
  chat ls <REQ> | chat post <REQ> "<text>"
  eval scorecards [--by node|recipe|skill] [--workflow <id>]
  eval collect [--target node:<workflow>/<node>|skill:<name>] [--defects]
  eval run <target> --variant '<json>'... [--judge '<model|json>'] [--repeats N] [--mock <file>]
  eval show <evalId>
  eval sample --input '<EvalSampleRequest JSON>' --reason <text>
  eval retire <caseId> --reason <text>
  quality sync [--req <runId>] --reason <text> | quality verify | quality repair --reason <text>
  attention tick [--no-resume] --reason <text>
  defect observations <REQ> | defect merges <REQ> --reason <text>
  defect merge <REQ> <suggestionId> --input '{"decision":"accept"}' --reason <text>
  defect miss <REQ> <defectId> <checkpointId> --input '<MissDecisionRequest JSON>' --reason <text>
  defect update <REQ> <defectId> --input '<DefectUpdateRequest JSON>' --reason <text>
  defect report <REQ> --title <text> --desc <text> --severity critical|major|minor
    [--ac AC-1]... [--evidence <path>]... [--link <url>]... [--reason <text>]
  defect attribute <REQ> <defectId> [--mock <file>]
  defect confirm <REQ> <defectId> [--note <text>]
  serve [--spaces <dir>] [--port 4870] [--host 127.0.0.1]
  auth setup-code [--project <目录> | --spaces <目录>] [--hub <url>] [--rotate]
  mobile pair [--hub <url>] [--url <手机可访问地址>] [--by <成员ID>]
  mobile ls|revoke <sessionId> [--hub <url>] [--by <成员ID>]
  wechat listen --project <空间目录> --by <成员ID> --config <腾讯微信账号文件>
  worker --hub URL --space ID --node ID --harness auto|codex|claude-code|pi|antigravity --project <专用目录> [--tag T]... [--agent id=cmd]... [--dir 目录]... [--workspace-root 目录]... [--concurrency N] [--worktree]
                                                从 stdin 读取单个 Worker token（仅 HTTPS 或本机 HTTP 隧道）
  link --hub URL --space ID --node ID --project <专用目录> [--harness auto|codex|...] [--tag T]... [--agent id=cmd]... [--dir 目录]... [--workspace-root 目录]... [--concurrency N] [--worktree] [--relink]
                                                --workspace-root 上报专用目录下一级非隐藏子目录，不跟随符号链接；合计最多 16 项
                                                首次连接或 --relink 时从 stdin 读取配对码（终端不回显）
                                                凭据保存在 ~/.meshonal-link（可用 MESHONAL_LINK_DIR 指定绝对路径）
                                                仅 HTTPS 或本机 HTTP 隧道；在前台运行单/多 Agent Worker

需求与空间管理：
  req new <title> [--desc-file <file>] [--workflow <id>] [--start] [--due <date>]
  req edit <REQ> [--title <text>] [--desc <text>] [--due <date|null>] [--owner <id>]
  req archive|restore|rm <REQ>
  space new <id> --name <名称> --spaces <根> [--template blank|standard|quick]
  space new <id> --name <名称> --spaces <根> --from <空间> --parts a,b
  space archive|restore|rm <id> --spaces <根> [--confirm <归档ID>]
  steward ask <问题> [--space <id>] [--thread <id>]
  steward risks|digest|proposals
  steward approve|reject|undo <id> [--confirm <名称>]
  kb ls
  kb new --kind <kind> --name <名称> [--config <json文件>]
  kb upload <id> <文件...>
  kb build <id> [--wait]
  kb query <问题> [--base <id>] [--top N]
  kb publish <id> [--force --reason <说明>]
  kb bind <id> [--off]
  kb migrate [--dry-run]
  kb secret set <名称>
  workflow convert <id> [--dry-run]

全局选项：
  --project <dir>   项目目录（默认 cwd，并向上查找 meshonal.config.json）
  --json            机器可读输出
  --help            显示帮助`

const EXTRA_STRINGS = {
  'desc-file': 'descFile', due: 'due', owner: 'owner', template: 'template', from: 'from', parts: 'parts',
  color: 'color', confirm: 'confirm', thread: 'thread', space: 'space', hub: 'hub', hash: 'hash', config: 'config',
  pr: 'pr', body: 'body', head: 'head',
} as const
const EXTRA_COMMANDS: Record<string, string[]> = {
  'desc-file': ['req'], due: ['req'], owner: ['req'], start: ['req'], template: ['space'], from: ['space'],
  parts: ['space'], color: ['space'], confirm: ['space', 'steward', 'req'], thread: ['steward'],
  space: ['steward', 'worker', 'link', 'install-service', 'uninstall-service'],
  hub: ['worker', 'link', 'install-service', 'mobile', 'auth'],
  rotate: ['auth'],
  pr: ['receipt'], body: ['receipt'], head: ['receipt'],
  hash: ['steward'], config: ['kb'], base: ['kb'], top: ['kb'], wait: ['kb'], force: ['kb'], off: ['kb'],
  'dry-run': ['kb', 'workflow', 'runs', 'install-service', 'uninstall-service'], rule: ['runs'], relink: ['link'],
  tag: ['worker', 'link', 'install-service'], agent: ['worker', 'link', 'install-service'], dir: ['worker', 'link', 'install-service'],
  'workspace-root': ['worker', 'link', 'install-service'],
  concurrency: ['worker', 'link', 'install-service'], worktree: ['worker', 'link', 'install-service'],
}
const LINK_FLAGS = new Set(['hub', 'space', 'node', 'project', 'harness', 'tag', 'agent', 'dir', 'workspace-root', 'concurrency', 'worktree', 'relink', 'help', 'json'])
const LINK_REPEATABLE_FLAGS = new Set(['tag', 'agent', 'dir', 'workspace-root'])
const OPTIONS = {
  pr: { type: 'string' }, body: { type: 'string' }, head: { type: 'string' },
  hub: { type: 'string' }, relink: { type: 'boolean' }, rotate: { type: 'boolean' },
  tag: { type: 'string', multiple: true }, agent: { type: 'string', multiple: true }, dir: { type: 'string', multiple: true },
  'workspace-root': { type: 'string', multiple: true },
  concurrency: { type: 'string' }, worktree: { type: 'boolean' },
  'desc-file': { type: 'string' }, due: { type: 'string' }, owner: { type: 'string' },
  template: { type: 'string' }, from: { type: 'string' }, parts: { type: 'string' }, color: { type: 'string' },
  confirm: { type: 'string' }, thread: { type: 'string' }, space: { type: 'string' }, hash: { type: 'string' },
  config: { type: 'string' }, base: { type: 'string', multiple: true }, top: { type: 'string' },
  wait: { type: 'boolean' }, force: { type: 'boolean' }, off: { type: 'boolean' }, start: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  rule: { type: 'string', multiple: true },
  by: { type: 'string' }, workflow: { type: 'string' }, target: { type: 'string' }, defects: { type: 'boolean' },
  repeats: { type: 'string' },
  node: { type: 'string', multiple: true },
  variant: { type: 'string', multiple: true }, judge: { type: 'string' },
  title: { type: 'string' }, desc: { type: 'string' }, severity: { type: 'string' }, note: { type: 'string' },
  hint: { type: 'string' }, tier: { type: 'string' }, input: { type: 'string' }, state: { type: 'string' },
  'budget-tokens': { type: 'string' }, 'budget-minutes': { type: 'string' },
  project: { type: 'string' },
  spaces: { type: 'string' },
  layout: { type: 'string' },
  edits: { type: 'string' },
  branch: { type: 'string' },
  url: { type: 'string' },
  purpose: { type: 'string' },
  role: { type: 'string' },

  json: { type: 'boolean' },
  help: { type: 'boolean' },
  name: { type: 'string' },
  link: { type: 'string', multiple: true },
  ac: { type: 'string', multiple: true },
  evidence: { type: 'string', multiple: true },
  kind: { type: 'string' },
  reason: { type: 'string' },
  version: { type: 'string' },
  arg: { type: 'string', multiple: true },
  harness: { type: 'string' },
  mock: { type: 'string' },
  'auto-approve': { type: 'boolean' },
  approve: { type: 'boolean' },
  reject: { type: 'boolean' },
  answer: { type: 'string' },
  choice: { type: 'string' },
  'no-resume': { type: 'boolean' },
  req: { type: 'string' },
  intent: { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
} as const

export function parseCliArgs(argv: string[]): ParsedCli {
  let parsed
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true, tokens: true })
  } catch (error) {
    if (argv.includes('link')) throw new UsageError('meshonal link 参数不合法；配对码只能从 stdin 输入')
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
  const [command, ...positionals] = parsed.positionals
  if (command === 'link') {
    const seen = new Set<string>()
    for (const token of parsed.tokens) {
      if (token.kind !== 'option') continue
      if (!LINK_FLAGS.has(token.name) || (!LINK_REPEATABLE_FLAGS.has(token.name) && seen.has(token.name))) throw new UsageError('meshonal link 不接受无关或重复选项')
      seen.add(token.name)
    }
  }
  const values = parsed.values
  const options: CliOptions = {
    json: values.json === true,
    help: values.help === true,
    arg: values.arg ?? [],
    autoApprove: values['auto-approve'] === true,
    approve: values.approve === true,
    reject: values.reject === true,
    budgetTokens: values['budget-tokens'], budgetMinutes: values['budget-minutes'],
    ...(values.defects === undefined ? {} : { defects: values.defects }),
    ...(values.node === undefined ? {} : { node: values.node }),
    ...(values.variant === undefined ? {} : { variant: values.variant }),
    noResume: values['no-resume'] === true,
    ...(values.rule === undefined ? {} : { rule: values.rule }),
    link: values.link?.[0], links: values.link, ac: values.ac, evidence: values.evidence,
  }
  for (const key of ['repeats', 'by', 'workflow', 'target', 'judge', 'title', 'desc', 'severity', 'note', 'hint', 'tier', 'input', 'state', 'project', 'name', 'kind', 'reason', 'version', 'harness', 'mock', 'answer', 'choice', 'req', 'intent', 'port', 'host', 'spaces', 'layout', 'edits', 'branch', 'url', 'purpose', 'role'] as const) {
    const value = values[key]
    if (value !== undefined) options[key] = value
  }
  for (const [flag, commands] of Object.entries(EXTRA_COMMANDS)) {
    if (Object.hasOwn(values, flag) && command && !commands.includes(command)) throw new UsageError(`--${flag} 不适用于 ${command}`)
  }
  for (const [flag, key] of Object.entries(EXTRA_STRINGS)) {
    const value = values[flag as keyof typeof EXTRA_STRINGS]
    if (value !== undefined) options[key] = value
  }
  Object.assign(options, { base: values.base, wait: values.wait, force: values.force, off: values.off,
    start: values.start, dryRun: values['dry-run'], relink: values.relink, rotate: values.rotate,
    tag: values.tag, agent: values.agent, dir: values.dir, workspaceRoots: values['workspace-root'],
    concurrency: values.concurrency, worktree: values.worktree })
  if (values.top !== undefined) {
    if (!/^\d+$/.test(values.top) || !Number.isSafeInteger(Number(values.top))) throw new UsageError('--top 必须是非负整数')
    options.top = Number(values.top)
  }
  return command === undefined ? { positionals, options } : { command, positionals, options }
}

/** 位置参数个数校验：少给 / 多给都报同一句。 */
export function expectPositionals(command: string, positionals: string[], min: number, max = min): string[] {
  if (positionals.length < min) throw new UsageError(`${command} 缺少参数（需要 ${min} 个，实际 ${positionals.length} 个）`)
  if (positionals.length > max) throw new UsageError(`${command} 参数过多（最多 ${max} 个，实际 ${positionals.length} 个）：${positionals.slice(max).join(' ')}`)
  return positionals
}

export function parsePositiveInt(value: string, name: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`${name} 必须是正整数：${value}`)
  }
  return Number(value)
}

/** `--arg k=v` 可重复；缺少 key 或等号视为参数错误，允许空 value，重复 key 后者覆盖。 */
export function parseRunArgs(values: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  for (const value of values) {
    const index = value.indexOf('=')
    if (index <= 0) throw new UsageError(`--arg 必须是 k=v 形式：${value}`)
    args[value.slice(0, index)] = value.slice(index + 1)
  }
  return args
}

export interface AnswerInput {
  decision?: string
  answer?: string
  note?: string
}

/** answer 的四个取值互斥，且必须选一个。 */
export function parseAnswerOptions(options: Pick<CliOptions, 'approve' | 'reject' | 'answer' | 'choice' | 'note'>): AnswerInput {
  const selected = [
    options.approve ? '--approve' : undefined,
    options.reject ? '--reject' : undefined,
    options.answer !== undefined ? '--answer' : undefined,
    options.choice !== undefined ? '--choice' : undefined,
  ].filter((value): value is string => value !== undefined)
  if (selected.length === 0) throw new UsageError('answer 需要 --approve、--reject、--answer 或 --choice 之一')
  if (selected.length > 1) throw new UsageError(`answer 的选项互斥：${selected.join(', ')}`)
  // 选项原文要留给 workflow 的条件做精确比较，说明只能走 --note；其余三种回答没有这个限制。
  if (options.note !== undefined && options.choice === undefined) throw new UsageError('--note 只能和 --choice 一起用')
  if (options.approve) return { decision: 'approve' }
  if (options.reject) return { decision: 'reject' }
  if (options.choice !== undefined) return { decision: 'choice', answer: options.choice, ...(options.note === undefined ? {} : { note: options.note }) }
  return { answer: options.answer }
}
