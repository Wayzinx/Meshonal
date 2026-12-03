/**
 * 本机档命令守卫（36 §3.3）：Claude Code 的 PreToolUse hook，只有拒绝档。
 * 自包含、只用 node 内置模块：生产环境 node 直接跑编译后的 .js，源码环境 node 直接跑 .ts（类型擦除）。
 * 不是安全边界（真正的边界是 bwrap / docker），只拦写错一个路径就收不回来的命令。
 * 守卫自身出错时 hook 进程以非 0、非 2 退出，Claude Code 照常放行：宁可漏拦，不卡死流水线。
 */
import { readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export interface GuardContext {
  cwd: string
  /** 允许改动的目录：节点工作目录、公共存放区、读写挂载、临时目录。 */
  roots: string[]
  home: string
}

export type GuardDecision = { allow: true } | { allow: false; rule: string; detail: string }

interface Lexed {
  commands: string[][]
  /** $( )、反引号、<( ) 里的命令，单独再查一遍。 */
  nested: string[]
}

const REDIRECT = '\u0000>'
const ALLOW: GuardDecision = { allow: true }
const deny = (rule: string, detail: string): GuardDecision => ({ allow: false, rule, detail })
const PROTECTED_BRANCH = /^(?:refs\/heads\/)?(?:main|master|trunk|develop|production|release(?:\/.*)?)$/
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
const DB_CLIENT = /\b(?:psql|mysql|mariadb|sqlite3|mongo|mongosh|redis-cli|clickhouse(?:-client)?|sqlcmd)\b/
const DB_DESTRUCTIVE = /\bdrop\s+(?:database|schema)\b|\btruncate\s+(?:table\s+)?\w|\bflushall\b|\bflushdb\b|\bdropDatabase\s*\(/i
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^\n;&|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\bbase64\s+(?:-d|-D|--decode)\b[^\n;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/
const FORK_BOMB = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/
const SYSTEM_COMMANDS = new Set(['mkfs', 'fdisk', 'sfdisk', 'parted', 'wipefs', 'shutdown', 'reboot', 'halt', 'poweroff'])

/** 读 `<<` / `<<-` 后面的结束标记；返回标记和它结束的位置。 */
function heredocAt(script: string, at: number): { delimiter: string; strip: boolean; end: number } | undefined {
  let j = at + 2
  const strip = script[j] === '-'
  if (strip) j++
  while (script[j] === ' ' || script[j] === '\t') j++
  const match = /^(['"]?)([^\s'"<>;&|()]+)\1/.exec(script.slice(j))
  return match ? { delimiter: match[2]!, strip, end: j + match[0].length - 1 } : undefined
}

/** 从换行符 newline 开始跳过 heredoc 正文，返回最后一个结束标记所在行的行尾。 */
function skipHeredocs(script: string, newline: number, docs: Array<{ delimiter: string; strip: boolean }>): number {
  let i = newline
  for (const doc of docs.splice(0)) {
    for (let at = i + 1; ;) {
      const eol = script.indexOf('\n', at)
      const line = script.slice(at, eol < 0 ? undefined : eol)
      if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.delimiter || eol < 0) { i = eol < 0 ? script.length : eol; break }
      at = eol + 1
    }
  }
  return i
}

/** 找与 open 位置的 '(' 配对的 ')'，跳过引号和 heredoc 正文里的括号；找不到返回 -1。 */
function matchParen(script: string, open: number): number {
  let depth = 0
  const docs: Array<{ delimiter: string; strip: boolean }> = []
  for (let i = open; i < script.length; i++) {
    const c = script[i]
    if (c === '\\') { i++; continue }
    if (c === '<' && script[i + 1] === '<' && script[i + 2] !== '<') { const doc = heredocAt(script, i); if (doc) { docs.push(doc); i = doc.end; continue } }
    if (c === '\n' && docs.length) { i = skipHeredocs(script, i, docs); continue }
    if (c === "'") { const end = script.indexOf("'", i + 1); if (end < 0) return -1; i = end; continue }
    if (c === '"') {
      let j = i + 1
      while (j < script.length && script[j] !== '"') j += script[j] === '\\' ? 2 : 1
      if (j >= script.length) return -1
      i = j
      continue
    }
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return -1
}

/** 简化的 shell 词法：拆出简单命令（引号已去掉）、重定向目标和嵌套命令；引号不配对时返回 undefined。 */
export function lexShell(script: string): Lexed | undefined {
  const commands: string[][] = []
  const nested: string[] = []
  const heredocs: Array<{ delimiter: string; strip: boolean }> = []
  let words: string[] = []
  let word = ''
  let inWord = false
  const endWord = () => { if (inWord) words.push(word); word = ''; inWord = false }
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = [] }
  const substitution = (start: number, open: number): number => {
    const end = matchParen(script, open)
    if (end < 0) return -1
    nested.push(script.slice(open + 1, end))
    word += script.slice(start, end + 1)
    inWord = true
    return end
  }
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!
    const next = script[i + 1]
    if (c === '\\') {
      if (next !== undefined && next !== '\n') { word += next; inWord = true }
      i++
      continue
    }
    if (c === "'" || (c === '$' && next === "'")) {
      const from = c === '$' ? i + 2 : i + 1
      let end = from
      while (end < script.length && script[end] !== "'") end += c === '$' && script[end] === '\\' ? 2 : 1
      if (end >= script.length) return undefined
      word += script.slice(from, end)
      inWord = true
      i = end
      continue
    }
    if (c === '"') {
      let j = i + 1
      for (; j < script.length && script[j] !== '"'; j++) {
        const d = script[j]!
        if (d === '\\' && j + 1 < script.length) { word += script[++j]; continue }
        if (d === '$' && script[j + 1] === '(') { const end = substitution(j, j + 1); if (end < 0) return undefined; j = end; continue }
        if (d === '`') { const end = script.indexOf('`', j + 1); if (end < 0) return undefined; nested.push(script.slice(j + 1, end)); word += script.slice(j, end + 1); j = end; continue }
        word += d
      }
      if (j >= script.length) return undefined
      inWord = true
      i = j
      continue
    }
    if (c === '$' && next === '(') { const end = substitution(i, i + 1); if (end < 0) return undefined; i = end; continue }
    if (c === '`') {
      const end = script.indexOf('`', i + 1)
      if (end < 0) return undefined
      nested.push(script.slice(i + 1, end))
      word += script.slice(i, end + 1)
      inWord = true
      i = end
      continue
    }
    if ((c === '<' || c === '>') && next === '(') { endWord(); const end = matchParen(script, i + 1); if (end < 0) return undefined; nested.push(script.slice(i + 2, end)); i = end; continue }
    if (c === '#' && !inWord) { while (i + 1 < script.length && script[i + 1] !== '\n') i++; continue }
    if (c === '\n') {
      endCommand()
      // heredoc 正文不是命令：跳到结束标记那一行之后
      i = skipHeredocs(script, i, heredocs)
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); continue }
    if (c === '<' && next === '<' && script[i + 2] !== '<') {
      endWord()
      const doc = heredocAt(script, i)
      if (!doc) return undefined
      heredocs.push(doc)
      i = doc.end
      continue
    }
    if (c === '>') {
      endWord()
      if (next === '&' && /\d|-/.test(script[i + 2] ?? '')) { i += 2; continue }
      if (next === '>' || next === '|' || next === '&') i++
      words.push(REDIRECT)
      continue
    }
    if (c === '<') { endWord(); continue }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') { endCommand(); continue }
    if (/\d/.test(c) && !inWord && next === '>') continue
    word += c
    inWord = true
  }
  endCommand()
  return { commands, nested }
}

const base = (command: string) => command.slice(command.lastIndexOf('/') + 1)

/** 剥掉 sudo / env / xargs / timeout 这类包装和前置的变量赋值，剩下真正执行的命令。 */
function unwrap(argv: string[]): string[] {
  let rest = argv
  for (let changed = true; changed && rest.length;) {
    changed = false
    while (rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]!)) { rest = rest.slice(1); changed = true }
    const head = base(rest[0] ?? '')
    const withValue: Record<string, string[]> = {
      sudo: ['-u', '-g', '-C', '-p'], doas: ['-u'], env: ['-u', '-C', '-S'], nice: ['-n'], timeout: ['-s', '-k'],
      xargs: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a'], stdbuf: ['-i', '-o', '-e'], watch: ['-n', '-d'],
    }
    if (head in withValue || ['nohup', 'time', 'command', 'builtin', 'exec', '{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until'].includes(head)) {
      rest = rest.slice(1)
      while (rest.length && (rest[0]!.startsWith('-') || (head === 'env' && /^[A-Za-z_]\w*=/.test(rest[0]!)))) {
        rest = withValue[head]?.includes(rest[0]!) ? rest.slice(2) : rest.slice(1)
      }
      if (head === 'timeout' && rest.length) rest = rest.slice(1)
      changed = true
    }
  }
  return rest
}

function normalizePath(path: string): string {
  return path.replace(/^\/private(?=\/(?:var|tmp)(?:\/|$))/, '')
}

/** 把命令行里的路径解析成绝对路径；通配符取它所在的目录；含有展不开的变量或命令替换时返回 undefined。 */
function resolveTarget(raw: string, ctx: GuardContext): { path: string; glob: boolean } | undefined {
  let path = raw
  if (path === '~' || path.startsWith('~/')) path = ctx.home + path.slice(1)
  path = path.replace(/\$\{HOME\}|\$HOME\b/g, ctx.home)
  if (/\$|`/.test(path)) return undefined
  const glob = path.search(/[*?[]/)
  if (glob >= 0) path = path.slice(0, glob).replace(/[^/]*$/, '') || '.'
  return { path: normalizePath(resolve(ctx.cwd, path)), glob: glob >= 0 }
}

function within(path: string, roots: string[], strict: boolean): boolean {
  return roots.some((root) => {
    const rel = relative(normalizePath(root), path)
    if (rel === '') return !strict
    return !rel.startsWith('..') && !isAbsolute(rel)
  })
}

const operands = (args: string[]) => {
  const out: string[] = []
  let literal = false
  for (const arg of args) {
    if (arg === REDIRECT) break
    if (!literal && arg === '--') { literal = true; continue }
    if (!literal && arg.startsWith('-') && arg !== '-') continue
    out.push(arg)
  }
  return out
}

function checkPaths(paths: string[], ctx: GuardContext, rule: string, strict: boolean): GuardDecision {
  for (const raw of paths) {
    const target = resolveTarget(raw, ctx)
    // `rm -rf "$DIR"` 在 DIR 没设时就是删根目录：目标整个是一个变量时不放行
    if (target === undefined) { if (/^\$\{?\w+\}?\/?$/.test(raw)) return deny(rule, `目标 ${raw} 是没展开的变量`); continue }
    // `rm -rf dist/*` 删的是目录里的东西：通配符所在的目录本身是工作目录也可以
    if (within(target.path, ctx.roots, strict && !target.glob)) continue
    return deny(rule, within(target.path, ctx.roots, false) ? `${raw} 是整个工作目录，不能整个删掉或挪走` : `${raw} 不在允许改动的目录里（工作目录、公共存放区、临时目录）`)
  }
  return ALLOW
}

function checkGitPush(args: string[]): GuardDecision {
  const push = args.indexOf('push')
  if (push < 0) return ALLOW
  const rest = args.slice(push + 1)
  if (rest.some((arg) => /^(?:-f|--force(?:-with-lease(?:=.*)?|-if-includes)?|--mirror|--prune)$/.test(arg) || /^-[a-z]*f/.test(arg) || arg.startsWith('+'))) {
    return deny('git-force-push', '流水线里不强推；需要改写远端历史时交给人处理')
  }
  // 第一个操作数是远端；`HEAD:main`、`:main`（删除）、`--delete main` 的目标都是冒号后面那段
  for (const ref of operands(rest).slice(1)) {
    const target = ref.slice(ref.indexOf(':') + 1)
    if (PROTECTED_BRANCH.test(target)) return deny('git-push-protected', `不直接推送或删除受保护分支 ${target}；合入由交付流程完成`)
  }
  return ALLOW
}

function checkSimple(argv: string[], ctx: GuardContext, depth: number): GuardDecision {
  const writes = argv.flatMap((item, index) => item === REDIRECT && argv[index + 1] !== undefined ? [argv[index + 1]!] : [])
  const outside = checkPaths(writes.filter((path) => !/^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/.test(path)), ctx, 'write-outside', false)
  if (!outside.allow) return outside
  const args = unwrap(argv.filter((item, index) => item !== REDIRECT && argv[index - 1] !== REDIRECT))
  if (!args.length) return ALLOW
  const command = base(args[0]!)
  const rest = args.slice(1)
  if (SHELLS.has(command)) {
    const flag = rest.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg))
    return flag >= 0 && rest[flag + 1] !== undefined ? checkCommand(rest[flag + 1]!, ctx, depth + 1) : ALLOW
  }
  if (command === 'eval') return checkCommand(rest.join(' '), ctx, depth + 1)
  if (['rm', 'rmdir', 'unlink', 'shred'].includes(command)) {
    const recursive = command === 'rmdir' || rest.some((arg) => arg === '--recursive' || /^-[a-zA-Z]*[rR]/.test(arg))
    return checkPaths(operands(rest), ctx, 'rm-outside', recursive)
  }
  if (command === 'find' && rest.some((arg, index) => arg === '-delete' || (/^-exec(?:dir)?$/.test(arg) && ['rm', 'shred', 'unlink'].includes(base(rest[index + 1] ?? ''))))) {
    const roots = rest.slice(0, Math.max(0, rest.findIndex((arg) => /^[-(!]/.test(arg)))) || []
    return checkPaths(roots.length ? roots : ['.'], ctx, 'find-delete-outside', false)
  }
  if (command === 'mv') return checkPaths(operands(rest).slice(0, -1), ctx, 'mv-outside', true)
  if (['chmod', 'chown', 'chgrp'].includes(command)) return checkPaths(operands(rest).slice(1), ctx, 'chmod-outside', false)
  if (command === 'truncate') return checkPaths(operands(rest.filter((arg, index) => !['-s', '--size', '-r', '--reference'].includes(rest[index - 1] ?? ''))), ctx, 'truncate-outside', false)
  if (command === 'tee') return checkPaths(operands(rest), ctx, 'write-outside', false)
  if (command === 'dd') {
    const target = rest.find((arg) => arg.startsWith('of='))?.slice(3)
    if (target && /^\/dev\//.test(target) && target !== '/dev/null') return deny('disk', `dd 写设备 ${target}`)
    return target ? checkPaths([target], ctx, 'write-outside', false) : ALLOW
  }
  if (SYSTEM_COMMANDS.has(command) || command.startsWith('mkfs.')) return deny('system', `${command} 会动磁盘或关机`)
  if (command === 'diskutil' && /^(?:erase|partition|zero|random|secureErase|reformat)/i.test(rest[0] ?? '')) return deny('disk', `diskutil ${rest[0]}`)
  if (command === 'init' && ['0', '6'].includes(rest[0] ?? '')) return deny('system', `init ${rest[0]}`)
  if (command === 'systemctl' && ['poweroff', 'reboot', 'halt', 'kexec'].includes(rest[0] ?? '')) return deny('system', `systemctl ${rest[0]}`)
  if (command === 'kill' && rest.includes('-1') && rest.at(-1) === '-1') return deny('system', 'kill -1 会杀掉所有进程')
  if (command === 'git') return checkGitPush(rest)
  return ALLOW
}

export function checkCommand(command: string, ctx: GuardContext, depth = 0): GuardDecision {
  if (depth > 4) return deny('unparsable', '命令嵌套太深')
  if (FORK_BOMB.test(command)) return deny('system', 'fork bomb')
  if (/\$\{?IFS\b/.test(command)) return deny('obfuscated', '用 IFS 拼命令')
  if (PIPE_TO_SHELL.test(command)) return deny('pipe-to-shell', '把下载或解码的内容直接交给 shell 执行')
  if (DB_CLIENT.test(command) && DB_DESTRUCTIVE.test(command)) return deny('db-destructive', '删库 / 清表')
  const lexed = lexShell(command)
  if (!lexed) return deny('unparsable', '引号或括号不配对，看不懂这条命令')
  for (const argv of lexed.commands) {
    const decision = checkSimple(argv, ctx, depth)
    if (!decision.allow) return decision
  }
  for (const inner of lexed.nested) {
    const decision = checkCommand(inner, ctx, depth + 1)
    if (!decision.allow) return decision
  }
  return ALLOW
}

/** 允许改动的目录：调用方给的（工作目录、读写挂载）加上临时目录。 */
export function guardContext(cwd: string, roots: string[], home = homedir()): GuardContext {
  return { cwd, home, roots: [...new Set([cwd, ...roots, tmpdir(), '/tmp', '/var/folders'].map((root) => normalizePath(resolve(root))))] }
}

/** 给 agent 看的拒绝说明：说清是哪条规则，别让它换个写法绕过去。 */
export function denialMessage(decision: Extract<GuardDecision, { allow: false }>): string {
  return `流水线命令守卫拒绝了这条命令（${decision.rule}）：${decision.detail}。不要换个写法绕过；确实需要，就在最终回复里说明原因，由人处理。`
}

function main(): void {
  let input: { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown }
  try { input = JSON.parse(readFileSync(0, 'utf8')) } catch { process.exit(0) }
  if (input.tool_name !== 'Bash' || typeof input.tool_input?.command !== 'string') process.exit(0)
  let roots: string[] = []
  try { roots = JSON.parse(process.env.MESHONAL_GUARD_ROOTS ?? '[]') } catch {}
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd()
  const decision = checkCommand(input.tool_input.command, guardContext(cwd, roots.filter((root) => typeof root === 'string')))
  if (decision.allow) process.exit(0)
  // exit 2：Claude Code 拦下这次工具调用，把 stderr 交给模型
  process.stderr.write(denialMessage(decision))
  process.exit(2)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
