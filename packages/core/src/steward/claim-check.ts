import type { DeviceTaskClaimCheck } from '../api.js'
import type { HarnessEvent } from '../types.js'
import { isObject } from '../insights/artifacts.js'

type Claim = DeviceTaskClaimCheck['claims'][number]
type ToolCall = Omit<Extract<HarnessEvent, { type: 'tool_call' }>, 'type'>

/** 后面跟着这些就不是在报结果："测试通过率""测试通过后再合并""复测通过 start_test.py 执行"（通过 = 经由）。 */
const NOT_RESULT = String.raw`(?!\s*[\x60A-Za-z_./-]|率|数|情况|标准|条件|门槛|与否|的|后|前|时|才|再|就|即|则|方|吗)`
const TEST = String.raw`(?:单测|单元测试|集成测试|回归测试|冒烟测试|测试|测试用例)`
const ALL = String.raw`(?:已经|已|均|都|全部|全)`
const BRANCH = String.raw`(?:分支|仓库|远端|远程|本地|主干)`
const PULL = String.raw`(?:PR|MR|pull request|merge request|合并请求)`

const CLAIMS: ReadonlyArray<{ kind: Claim['kind']; missing: string; patterns: RegExp[] }> = [
  { kind: 'tests_passed', missing: '工具调用里没有跑成功的测试命令', patterns: [
    new RegExp(String.raw`${TEST}(?:(?:和|及|与|、)[^，。；]{1,30}?)?\s*${ALL}*\s*通过${NOT_RESULT}`),
    new RegExp(String.raw`通过了?(?:全部|所有)(?:的)?${TEST}`),
    new RegExp(String.raw`用例${ALL}+通过${NOT_RESULT}`),
    /\btests?(?:\s+suites?)?\s+(?:(?:are|were|have|has|all|now|still)\s+)*(?:passed|passing|green)\b|\btests\s+(?:all\s+|now\s+)*pass\b/i,
  ] },
  { kind: 'committed', missing: '工具调用里没有成功的提交命令', patterns: [
    new RegExp(String.raw`(?:代码|改动|修改|更改|变更|补丁|修复|文件|实现)[^，。；]{0,20}?${ALL}+提交(?!给|审|申请|工单|评审|确认|\s*${PULL})`, 'i'),
    /已(?:经)?提交了?\s*(?:\d+\s*[项个处条]\s*)?(?:代码|更改|改动|修改|变更|修复|补丁)/,
    new RegExp(String.raw`已(?:经)?(?:将[^，。；]{1,80}?)?提交(?:至|到|进)[^，。；]{0,16}?${BRANCH}`),
    /^[-*\d.\s]*(?:并|且|也)?已(?:经)?(?:全部)?提交(?:并推送)?\s*(?:$|[（(`])/,
    /已(?:经)?\s*(?:git\s+)?commit/i,
    /\bcommitted\s+(?:(?:the|my|all|these|this|both)\s+)*(?:changes?|code|fix(?:es)?|work|files?)\b|\b(?:changes?|code|fix(?:es)?|work|files?)\s+(?:(?:have|has|been|were|was|are|is|now|all)\s+)+committed\b/i,
  ] },
  { kind: 'pr_opened', missing: '没有找到创建 PR 的工具调用，也没有给链接', patterns: [
    new RegExp(String.raw`已(?:经)?(?:创建|打开|提交|发起|新建|开)[了好]?\s*(?:一个\s*|草稿\s*)?${PULL}`, 'i'),
    new RegExp(String.raw`${PULL}\s*(?:[#!]?\d+\s*)?已(?:经)?(?:创建|打开|提交|发起|新建)`, 'i'),
    new RegExp(String.raw`\b(?:opened|created|submitted)\s+(?:(?:a|the|new|draft)\s+)*${PULL}\b`, 'i'),
  ] },
]

/** 说法前面出现这些就不算声称做成了：否定、条件、要求、目标。 */
const NOT_STATED = new RegExp([
  String.raw`未|没|不(?![仅但光])|无法|尚|并非|\[ \]`,
  String.raw`如(?:果|测试|单测|全部|所有)|若(?!干)|一旦|除非|直到|只有|等待|等到|待(?!办)|(?:^|[^相适恰])当(?![前天日时地])`,
  String.raw`确保|保证|需(?!求)|须|应(?:该|当)|要求|才算|视为|算作|是否|能否|请(?!求)|(?:让|使得?)\S{0,6}$`,
  String.raw`(?:标准|条件|前提|目标|criteri(?:on|a))[^：:]{0,6}[：:]`,
  String.raw`(?<!已|已经)将`,
  String.raw`\b(?:if|when|once|until|unless|should|must|needs?|will|would|ensure|make sure|expect(?:ed)?|not|never|without|before|after|whether|so that|to get)\b|n't\b`,
].join('|'), 'i')

/** 找出收尾发言里的声称；代码块、引用和逐条照抄的完成标准不是它自己的说法。 */
function claimsIn(text: string): Array<{ kind: Claim['kind']; missing: string; snippet: string }> {
  const own = text.replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/^\s*>.*$/gm, '').replace(/"criterion"\s*:\s*"(?:[^"\\]|\\.)*"/g, '')
  const clauses = own.split(/[。！？?；;，,\n]|!(?!\d)/)
  return CLAIMS.flatMap(({ kind, missing, patterns }) => {
    for (const clause of clauses) for (const pattern of patterns) {
      const match = pattern.exec(clause)
      if (match && !NOT_STATED.test(clause.slice(0, match.index + match[0].length))) return [{ kind, missing, snippet: clause.trim().slice(0, 80) }]
    }
    return []
  })
}

/** 只看不跑的命令；仓库名、文件名里常带 test，不能算跑过测试。 */
const VIEWER = /^\s*(?:cd|cat|head|tail|less|ls|rg|grep|find|sed|awk|wc|git|echo|mkdir|rm|cp|mv|touch|which)\b/
const runsTests = (command: string) => command.split(/&&|\|\||[;|\n]/).map((part) => part.replace(/^\s*\S*sh\s+-\w*c\s+['"]?/, ''))
  .some((part) => !VIEWER.test(part) && /test|\bspec\b|\bjest\b|\bmocha\b/i.test(part.replace(/[^\s'"]*\//g, '')))
const PROOF: Record<Claim['kind'], (command: string) => boolean> = {
  tests_passed: runsTests,
  committed: (command) => /\bgit\b[^|;&\n]*\b(?:commit|merge|cherry-pick|revert|am)\b/.test(command),
  pr_opened: (command) => /\b(?:pr|mr|pull[-_ ]?requests?|merge[-_ ]?requests?)\b[^\n]{0,40}\bcreate\b|create[-_ ]?(?:pr|mr|pull[-_]?request|merge[-_]?request)\b/i.test(command),
}

const stringsIn = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(stringsIn) : isObject(value) ? Object.values(value).flatMap(stringsIn) : []

/** 各家给法不同：Codex 是命令行原文，其他是 JSON 参数（command、cmd、CommandLine、commands[]…）；没有命令的（读文件、MCP）只剩工具名可看。 */
function commandOf({ tool, input }: ToolCall): string {
  let args: unknown
  try { args = JSON.parse(input) } catch { return input }
  if (Array.isArray(args) && args.every((item) => typeof item === 'string')) return args.join(' ')
  const commands = isObject(args) ? Object.entries(args).flatMap(([key, value]) => /^(?:command|cmd|script|steps|verify)/i.test(key) ? stringsIn(value) : []) : []
  return commands.length ? commands.join('\n') : tool
}

/**
 * 核对收尾发言（docs/design/50 §9）：说了"测试通过 / 已提交 / 已开 PR"，就到成功的工具调用里找对应的命令。
 * 没找到只说明没有依据，不等于没做；成败由门禁和交付校验判断。
 */
export function verifyDeviceTaskClaims(input: { finalText: string; events: ToolCall[] }): DeviceTaskClaimCheck {
  const commands = input.events.filter((call) => call.phase !== 'start' && call.ok !== false).map(commandOf)
  const linked = /https?:\/\/[^\s)]+\/(?:pull|merge_requests)\/\d+/i.test(input.finalText)
  const claims = claimsIn(input.finalText).map(({ kind, missing, snippet }): Claim => {
    const verified = kind === 'pr_opened' && linked || commands.some(PROOF[kind])
    return { kind, snippet, verified, ...(verified ? {} : { reason: missing }) }
  })
  return { ok: claims.every((claim) => claim.verified), claims }
}

/** 没有依据的说法。工具调用记录可能很长，有声称时才去取。 */
export async function unverifiedClaims(finalText: string, calls: () => ToolCall[] | Promise<ToolCall[]>): Promise<Claim[]> {
  if (!claimsIn(finalText).length) return []
  return verifyDeviceTaskClaims({ finalText, events: await calls() }).claims.filter((claim) => !claim.verified)
}

/**
 * 构造轻量跨 Harness 交接摘要 / 重试打回交接卡（docs/design/36 §7、40 §3.3），严格控在 <=800 字内。
 */
export function buildHandoffSummary(input: {
  goal: string
  fromHarness?: string
  toHarness?: string
  changedFiles?: string[]
  verifiedFacts?: string[]
  previousFailure?: string
  nextSteps?: string[]
  worktreePath?: string
}): string {
  const parts: string[] = [
    input.fromHarness && input.toHarness
      ? `【交接摘要】${input.fromHarness} → ${input.toHarness}`
      : '【交接摘要】上一轮执行要点',
    `- 目标：${input.goal.replace(/\s+/g, ' ').trim().slice(0, 160)}`,
  ]
  if (input.worktreePath) parts.push(`- 工作区：${input.worktreePath}`)
  if (input.changedFiles?.length) {
    parts.push(`- 已改文件（${input.changedFiles.length}）：${input.changedFiles.slice(0, 8).join(', ')}${input.changedFiles.length > 8 ? '…' : ''}`)
  }
  if (input.verifiedFacts?.length) {
    parts.push(`- 已核实：${input.verifiedFacts.slice(0, 4).join('；')}`)
  }
  if (input.previousFailure?.trim()) {
    parts.push(`- 上轮卡点：${input.previousFailure.replace(/\s+/g, ' ').trim().slice(0, 180)}`)
  }
  if (input.nextSteps?.length) {
    parts.push(`- 建议下一步：${input.nextSteps.slice(0, 4).join('；')}`)
  }
  return parts.join('\n').slice(0, 800)
}
