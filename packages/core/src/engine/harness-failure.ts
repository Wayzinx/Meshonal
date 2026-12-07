import { formatResetAt, parseRetryAt } from './retry-at.js'

/**
 * harness 调用期的环境类失败：登录 / 密钥、额度与限流、服务过载、进程起不来、超时。
 * 换一个 harness 可能就能继续，所以按角色的 fallback 链切换；产物、完成标准、判决这类失败不在此列。
 */
const SETTINGS = '「空间设置 › 模型与 Harness」'
const KINDS: Array<[RegExp, string, string]> = [
  [/Process timeout after \d+ms|ACP 运行超时（timeout）|Native request timed out after \d+ms/i, '调用超时', '稍后重试，或调大节点的 timeoutMs'],
  [/failed to authenticate|authentication[_\s-]?(?:error|failed|required)|\boauth|unauthori[sz]ed|\b401\b|\bsign[\s-]?in\b|not logged in|log[\s-]?in required|invalid (?:api[\s_-]?key|x-api-key|credentials?)|missing api[\s_-]?key|api[\s_-]?key (?:is )?(?:missing|invalid|not set)|登录已?过期|未登录|请先?登录|认证失败|鉴权失败/i,
    '登录或认证失败', `在本机重新登录该 harness，或到${SETTINGS}检查密钥；也可以给角色配置 fallback 换一个 harness`],
  // 并发上限（Concurrency limit exceeded for user）是按账号限流：同一把密钥被别的会话占满时出现，稍后即可恢复。
  [/\b429\b|rate[\s_-]?limit|concurren(?:cy|t)[\s_-]?(?:limit|requests?)|too many requests|quota|usage limit|额度|限流/i, '额度用完或被限流', `稍后重试，或到${SETTINGS}给角色换一个 harness / 模型`],
  [/\b5(?:02|03|29)\b|overloaded|service unavailable|bad gateway/i, '服务暂不可用', `稍后重试，或到${SETTINGS}给角色换一个 harness / 模型`],
  [/incomplete codex stream|missing terminal turn\.completed|unexpected eof|stream (?:closed|ended|aborted|interrupted|disconnected)|econnreset|etimedout|socket hang up|fetch failed/i,
    '服务连接中断', `稍后重试，或到${SETTINGS}给角色配置备用 harness / 模型`],
  [/provider request failed|check address, credentials and request configuration|不支持 provider 协议/i,
    'Provider 配置或服务不可用', `到${SETTINGS}核对 Provider 协议与地址，或切到其他可用 harness`],
  [/Process error:|Process setup failed|\bspawn\b.*\b(?:ENOENT|EACCES)\b|command not found/i, '进程启动失败', `检查该 harness 是否已安装、可执行，${SETTINGS}会标出不可用的 harness`],
  [/timeout|timed out/i, '调用超时', '稍后重试，或调大节点的 timeoutMs'],
]

export interface HarnessCircuitPolicy {
  threshold: number
  cooldownMs: number
}

/** 认证/协议/进程缺失属于硬故障，首错即短熔断避免同一次运行反复撞墙；502/断流/限流允许连续失败 3 次后短熔断。 */
export function circuitPolicyForKind(kind: string): HarnessCircuitPolicy {
  if (kind === '登录或认证失败' || kind === '进程启动失败' || kind === 'Provider 配置或服务不可用') {
    return { threshold: 1, cooldownMs: 15 * 60_000 }
  }
  return { threshold: 3, cooldownMs: 3 * 60_000 }
}
/** 过一会儿自己会恢复的环境失败：值得原地等待后重试；登录、配置、进程缺失等了也没用，超时重跑代价高，都不算。 */
export function isTransientEnvFailure(kind: string): boolean {
  return kind === '额度用完或被限流' || kind === '服务暂不可用' || kind === '服务连接中断'
}
const HINT = '\n处理建议：'

// 上下文超长不是环境问题：换一个 harness 也一样塞不下，该由节点拆分或压缩，不降级、不计熔断。
const CONTEXT_OVERFLOW = /context[\s_-]?length[\s_-]?exceeded|maximum context length|context limit reached|prompt is too long|input is too long|exceeds? (?:the )?(?:model'?s? )?(?:maximum )?context(?: window| length)?|上下文(?:长度)?(?:超长|超限|超出|过长)|超出(?:模型)?(?:的)?上下文/i

/** 环境类失败的类别；不是环境问题（含业务失败、上下文超长）时返回 undefined。 */
export function harnessEnvFailure(message: string): string | undefined {
  if (/(?:^|\n)(?:用例|测试|断言|AssertionError\b|test (?:case|failed)\b)/i.test(message)) return undefined
  if (CONTEXT_OVERFLOW.test(message)) return undefined
  return KINDS.find(([pattern]) => pattern.test(message))?.[1]
}

const hintFor = (kind: string) => KINDS.find(([, label]) => label === kind)?.[2] ?? `到${SETTINGS}检查 harness`

/** 整条 fallback 链都没接住时，在报错后面接上给人的下一步；知道厂商给的恢复时间就一并写上。 */
export function withEnvHint(message: string, kind: string, resetAt?: number): string {
  return `${message}${HINT}${resetAt === undefined ? '' : `预计 ${formatResetAt(resetAt)}；`}${hintFor(kind)}`
}

/** 拆开报错原文和处理建议：群聊这类只放一句话的地方分开排版。 */
export function envFailureOf(message: string): { cause: string; kind?: string; hint?: string; resetAt?: number } {
  const at = message.indexOf(HINT)
  const cause = at < 0 ? message : message.slice(0, at)
  const kind = harnessEnvFailure(cause)
  // 恢复时间先读处理建议里引擎写下的绝对时刻（失败当时算好的），再看报错原文
  const resetAt = kind && isTransientEnvFailure(kind) ? (parseRetryAt(at < 0 ? '' : message.slice(at)) ?? parseRetryAt(cause))?.at : undefined
  return { cause, kind, hint: kind && `${resetAt === undefined ? '' : `预计 ${formatResetAt(resetAt)}；`}${hintFor(kind)}`, ...(resetAt === undefined ? {} : { resetAt }) }
}
