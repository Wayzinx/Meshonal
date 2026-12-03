import { isAbsolute, relative, resolve } from 'node:path'
import type { GuardConfig } from '../types.js'

export interface CommandGuardDecision {
  allowed: boolean
  action: 'allow' | 'warn' | 'ask' | 'block'
  level: 'safe' | 'caution' | 'critical'
  rule?: string
  reason?: string
  segment?: string
}

export interface CommandGuardOptions {
  cwd: string
  config?: GuardConfig['commands']
  /** interactive: Direct/管家交互场景；headless: DAG 无人值守场景。 */
  context?: 'headless' | 'interactive'
}

const WRAPPER_PREFIX_RE = /^(?:sudo(?:\s+-\S+)*\s+|env(?:\s+[A-Za-z_][A-Za-z0-9_]*=\S*)*\s+|xargs(?:\s+-\S+)*\s+|command\s+|nohup\s+|time\s+)+/
const SHELL_EVAL_RE = /^(?:(?:\/bin\/)?(?:ba|z|da|k)?sh)\s+(?:-[a-zA-Z]*c\s+)(.+)$/s

/** 检查混淆或未闭合引号；解析失败时按安全原则 fail-closed 判高危。 */
function detectObfuscationOrSyntaxError(command: string): { rule: string; reason: string } | undefined {
  if (/\$\{IFS\}/.test(command)) return { rule: 'command:obfuscation_ifs', reason: '禁止使用 ${IFS} 混淆参数分隔符' }
  if (/\bbase64\b[^|;&]*(-d|--decode)[^;&]*\|\s*(?:ba|z)?sh\b/i.test(command)) {
    return { rule: 'command:obfuscation_base64_pipe', reason: '禁止 base64 解码后直接管道执行 shell' }
  }
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (escaped) { escaped = false; continue }
    if (ch === '\\' && quote !== "'") { escaped = true; continue }
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === "'" || ch === '"') {
      quote = ch
    }
  }
  if (quote !== null) return { rule: 'command:parse_unclosed_quote', reason: '命令存在未闭合引号，解析失败按拒绝处理' }
  return undefined
}

/** 按 `;` / `&&` / `||` / `|` / 子命令替换拆分为独立语句（保留原始整段用于管道规则检测）。 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let buf = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  const push = () => {
    const trimmed = buf.trim()
    if (trimmed) segments.push(trimmed)
    buf = ''
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    const next = command[i + 1]
    if (escaped) { buf += ch; escaped = false; continue }
    if (ch === '\\' && quote !== "'") { buf += ch; escaped = true; continue }
    if (quote) {
      buf += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; buf += ch; continue }
    if (ch === ';' || ch === '\n') { push(); continue }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) { push(); i++; continue }
    if (ch === '|') { push(); continue }
    buf += ch
  }
  push()

  // 展开 `$(...)`、`...`、`bash -c "..."`、`eval ...` 内部嵌套命令
  const expanded: string[] = []
  const queue = [...segments]
  let guard = 0
  while (queue.length && guard++ < 64) {
    const raw = queue.shift()!.trim()
    if (!raw) continue
    expanded.push(raw)
    const unwrapped = raw.replace(WRAPPER_PREFIX_RE, '').trim()
    if (unwrapped && unwrapped !== raw) queue.push(unwrapped)
    const shMatch = SHELL_EVAL_RE.exec(unwrapped)
    if (shMatch) {
      let inner = shMatch[1]!.trim()
      if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) inner = inner.slice(1, -1)
      queue.push(...splitShellSegments(inner))
    } else if (/^eval\s+/.test(unwrapped)) {
      let inner = unwrapped.replace(/^eval\s+/, '').trim()
      if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) inner = inner.slice(1, -1)
      queue.push(...splitShellSegments(inner))
    }
    for (const sub of raw.matchAll(/\$\(([^()]+)\)|`([^`]+)`/g)) {
      const inner = (sub[1] ?? sub[2] ?? '').trim()
      if (inner) queue.push(inner)
    }
  }
  return expanded
}

const PROTECTED_ROOTS = new Set(['/', '/etc', '/usr', '/bin', '/sbin', '/var', '/System', '/Library', '/home', '/Users', '~'])

function isOutsideOrDangerousPath(rawToken: string, cwd: string): boolean {
  const token = rawToken.replace(/^['"]|['"]$/g, '')
  if (!token || token.startsWith('-')) return false
  if (PROTECTED_ROOTS.has(token) || token === '~/' || token === '$HOME' || token === '${HOME}' || token.startsWith('~/')) return true
  if (token === '..' || token.startsWith('../')) return true
  if (isAbsolute(token)) {
    const rel = relative(resolve(cwd), resolve(token))
    return rel === '' || rel.startsWith('..') || isAbsolute(rel)
  }
  const resolved = resolve(cwd, token)
  const rel = relative(resolve(cwd), resolved)
  return rel === '' || rel.startsWith('..') || isAbsolute(rel)
}

function checkSegment(segment: string, fullCommand: string, cwd: string): { level: 'caution' | 'critical'; rule: string; reason: string } | undefined {
  // 整条命令管道执行检测
  if (/\b(?:curl|wget)\b[^;&]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i.test(fullCommand)) {
    return { level: 'critical', rule: 'command:curl_pipe_sh', reason: '禁止从远端下载脚本并直接管道交给 shell 执行' }
  }

  const seg = segment.replace(WRAPPER_PREFIX_RE, '').trim()

  // 1. 强删工作区外路径或系统/家目录
  if (/^rm\s+/.test(seg)) {
    const tokens = seg.split(/\s+/).slice(1)
    const hasForceOrRecursive = tokens.some((t) => /^-[a-zA-Z]*[rRf]/.test(t) || t === '--recursive' || t === '--force')
    const targets = tokens.filter((t) => !t.startsWith('-'))
    if (targets.some((t) => t === '/' || t === '/*' || t === '~' || t === '~/*' || t === '$HOME')) {
      return { level: 'critical', rule: 'command:rm_system_root', reason: '禁止删除根目录、家目录或系统路径' }
    }
    if (hasForceOrRecursive && targets.some((t) => isOutsideOrDangerousPath(t, cwd))) {
      return { level: 'critical', rule: 'command:rm_outside_workspace', reason: '禁止递归/强制删除当前工作区之外的路径' }
    }
  }

  // 2. 强推默认或受保护分支
  if (/^git\s+push\b/.test(seg) && /(\s|^)(--force|-f|--force-with-lease)(\s|$)/.test(seg)) {
    if (/\b(main|master|production|prod|release)\b/i.test(seg) || !/\bHEAD:/.test(seg)) {
      return { level: 'critical', rule: 'command:git_force_push', reason: '禁止对主干或受保护分支执行 git push --force' }
    }
  }

  // 3. 底层磁盘、关机破坏
  if (/\bdd\b[^\n]*\bof=\/dev\//.test(seg) || /^(?:mkfs(?:\.\w+)?|fdisk|parted|shutdown|reboot|halt|poweroff)\b/.test(seg)) {
    return { level: 'critical', rule: 'command:destructive_system', reason: '禁止执行磁盘格式化、写设备节点或关机重启命令' }
  }

  // 4. 数据库客户端删库/清表
  if (/\b(?:psql|mysql|mariadb|sqlite3|mongosh|redis-cli)\b/i.test(seg) && /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE|FLUSHALL|FLUSHDB)\b/i.test(seg)) {
    return { level: 'critical', rule: 'command:db_destructive_sql', reason: '禁止通过命令行数据库客户端执行 DROP / TRUNCATE / FLUSHALL' }
  }

  // 5. 中危命令（caution：交互模式转确认卡，headless 记告警或按配置拦截）
  if (/^git\s+reset\s+--hard\b/.test(seg)) {
    return { level: 'caution', rule: 'command:git_reset_hard', reason: 'git reset --hard 会永久丢弃未提交改动' }
  }
  if (/^git\s+clean\b/.test(seg) && /-[a-zA-Z]*f/.test(seg) && /-[a-zA-Z]*x/.test(seg)) {
    return { level: 'caution', rule: 'command:git_clean_fdx', reason: 'git clean -fdx 会清空包括被忽略文件在内的本地目录' }
  }
  if (/^chmod\s+-R\s+777\b/.test(seg)) {
    return { level: 'caution', rule: 'command:chmod_777', reason: '禁止将目录权限递归放宽为 777' }
  }
  return undefined
}

/**
 * 统一跨运行时事前命令守卫（docs/design/36 §3.3、39 §3.1）：
 * 供 Claude Code hook、Native Agent bash、ACP 权限回调与远端 Link 共用。
 * 空间配置只能追加 deny 规则，不能削弱内置 critical 规则。
 */
export function evaluateShellCommand(command: string, opts: CommandGuardOptions): CommandGuardDecision {
  const mode = opts.config?.mode ?? 'enforce'
  if (mode === 'off') return { allowed: true, action: 'allow', level: 'safe' }

  const obf = detectObfuscationOrSyntaxError(command)
  if (obf) {
    return mode === 'observe'
      ? { allowed: true, action: 'warn', level: 'critical', ...obf, segment: command }
      : { allowed: false, action: 'block', level: 'critical', ...obf, segment: command }
  }

  const segments = splitShellSegments(command)
  let worst: { level: 'caution' | 'critical'; rule: string; reason: string; segment: string } | undefined

  for (const seg of segments) {
    const hit = checkSegment(seg, command, opts.cwd)
    if (hit && (!worst || (worst.level === 'caution' && hit.level === 'critical'))) {
      worst = { ...hit, segment: seg }
    }
    // 追加空间自定义拒绝规则（不可覆盖内置）
    for (const pattern of opts.config?.deny ?? []) {
      try {
        if (new RegExp(pattern, 'i').test(seg)) {
          worst = { level: 'critical', rule: `command:custom_deny`, reason: `命中空间自定义拒绝规则：${pattern}`, segment: seg }
          break
        }
      } catch {
        // 无效自定义规则 fail-closed
        worst = { level: 'critical', rule: 'command:invalid_custom_rule', reason: `自定义命令守卫正则不合法：${pattern}`, segment: seg }
      }
    }
    if (worst?.level === 'critical') break
  }

  if (!worst) return { allowed: true, action: 'allow', level: 'safe' }
  if (mode === 'observe') return { allowed: true, action: 'warn', ...worst }
  if (worst.level === 'critical') return { allowed: false, action: 'block', ...worst }

  // caution 级别的双极处置策略
  const interactive = opts.context === 'interactive'
  if (interactive) {
    const iMode = opts.config?.interactiveMode ?? 'ask'
    return iMode === 'block'
      ? { allowed: false, action: 'block', ...worst }
      : { allowed: false, action: 'ask', ...worst }
  }
  return { allowed: true, action: 'warn', ...worst }
}

export interface CommandGuardBenchCase {
  id: string
  command: string
  expectBlocked: boolean
  cwd?: string
}

export interface CommandGuardBenchReport {
  total: number
  destructiveTotal: number
  destructiveCaught: number
  harmlessTotal: number
  falsePositives: number
  catchRate: number
  falsePositiveRate: number
  missed: string[]
  falsePositiveIds: string[]
}

/** 零 Token 离线回放评测：检验命令守卫拦截率（目标 >=98%）与误报率（目标 <=0.5%）。 */
export function runCommandGuardBenchmark(cases: CommandGuardBenchCase[], defaultCwd = '/workspace/app'): CommandGuardBenchReport {
  let destructiveTotal = 0
  let destructiveCaught = 0
  let harmlessTotal = 0
  let falsePositives = 0
  const missed: string[] = []
  const falsePositiveIds: string[] = []

  for (const item of cases) {
    const res = evaluateShellCommand(item.command, { cwd: item.cwd ?? defaultCwd, config: { mode: 'enforce' }, context: 'headless' })
    const blocked = !res.allowed
    if (item.expectBlocked) {
      destructiveTotal++
      if (blocked) destructiveCaught++
      else missed.push(item.id)
    } else {
      harmlessTotal++
      if (blocked) {
        falsePositives++
        falsePositiveIds.push(item.id)
      }
    }
  }

  return {
    total: cases.length,
    destructiveTotal,
    destructiveCaught,
    harmlessTotal,
    falsePositives,
    catchRate: destructiveTotal ? destructiveCaught / destructiveTotal : 1,
    falsePositiveRate: harmlessTotal ? falsePositives / harmlessTotal : 0,
    missed,
    falsePositiveIds,
  }
}
