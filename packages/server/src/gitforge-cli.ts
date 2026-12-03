import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  openProject,
  readJsonFile,
  redactSecretLeaks,
  resolveSecret,
  writeFileAtomic,
  withFileLock,
  type GitForgeConfig,
  type ProjectStores,
} from '@meshonal/core'
import { createRedactor } from '@meshonal/harness'
import { dispatchGitForgeCommand } from './gitforge-dispatcher.js'
import { connectionCredential } from './connection-policy.js'
import { commandFrom } from './github-wire.js'
import type { M3Callbacks } from './m3-routes.js'
import { spaceId } from './space.js'

const REPO_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/
const FORGE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const SAFE_ARG_RE = /^[^-\x00-\x1f\x7f\s][^\x00-\x1f\x7f]{0,127}$/
const MAX_SEEN_IDS = 500
const MAX_STDOUT_BYTES = 2 * 1024 * 1024

export interface GitForgeCliExecInput {
  cmd: string[]
  env: Record<string, string>
  timeoutMs: number
  stdin?: string
}

export interface GitForgeCliExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type GitForgeCliRunner = (input: GitForgeCliExecInput) => Promise<GitForgeCliExecResult>

export interface GitForgePollReport {
  forgeId: string
  initializedRepos: string[]
  processed: number
  replied: number
  pausedReason?: string
}

interface PendingReply { id: string; number: string; kind: string; memberId: string; body: string }

interface ForgeStateFile {
  version: 1
  pausedReason?: string
  repos: Record<string, { lastPollAt: string; seenIds: string[]; pending?: PendingReply[] }>
}

function dotGet(value: unknown, path: string | undefined): unknown {
  if (!path) return value
  let current: unknown = value
  for (const part of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    if (!Object.hasOwn(current, part)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

function substituteArg(template: string, vars: Record<string, string>): string {
  // 单遍替换，避免注入值里的 {{...}} 被二次展开
  return template.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? vars[name]! : match)
}

export function validateGitForgeConfig(config: GitForgeConfig): void {
  if (!FORGE_ID_RE.test(config.id)) throw new Error(`gitForge.id 不合法：${config.id}`)
  if (!['notify', 'advise', 'agent'].includes(config.mode)) throw new Error(`gitForge.mode 不合法：${config.mode}`)
  if (!config.botLogin?.trim()) throw new Error('gitForge.botLogin 不能为空')
  if (!Array.isArray(config.poll?.cmd) || !config.poll.cmd.length) throw new Error('gitForge.poll.cmd 必须是非空命令数组')
  if (config.comment && (!Array.isArray(config.comment.cmd) || !config.comment.cmd.length)) throw new Error('gitForge.comment.cmd 必须是非空命令数组')
  for (const binding of config.bindings ?? []) {
    if (!REPO_RE.test(binding.repo) || binding.repo.startsWith('-')) {
      throw new Error(`gitForge.bindings.repo 不合法：${binding.repo}`)
    }
  }
}

function buildCliEnv(spec: GitForgeConfig): { env: Record<string, string>; secrets: string[] } {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '',
  }
  const secrets: string[] = []
  for (const [key, raw] of Object.entries(spec.env ?? {})) {
    if (raw.startsWith('$') && raw.length > 1) {
      const resolved = resolveSecret(raw.slice(1))
      if (resolved) {
        env[key] = resolved
        secrets.push(resolved)
      }
    } else {
      env[key] = raw
    }
  }
  return { env, secrets }
}

/** 纯 execFile/spawn(shell: false) 执行外部 CLI，绝不走 shell 拼接。 */
export const defaultGitForgeRunner: GitForgeCliRunner = ({ cmd, env, timeoutMs, stdin }) =>
  new Promise((resolve, reject) => {
    const [bin, ...args] = cmd
    if (!bin) { reject(new Error('CLI 命令为空')); return }
    const child = spawn(bin, args, { env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    const done = (result: GitForgeCliExecResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      done({ stdout: Buffer.concat(outChunks).toString('utf8'), stderr: 'CLI 执行超时', exitCode: 124 })
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      if (outBytes + chunk.length <= MAX_STDOUT_BYTES) { outChunks.push(chunk); outBytes += chunk.length }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes + chunk.length <= 64 * 1024) { errChunks.push(chunk); errBytes += chunk.length }
    })
    child.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', code => {
      done({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        exitCode: code ?? 1,
      })
    })
    if (stdin !== undefined) child.stdin.end(stdin, 'utf8')
    else child.stdin.end()
  })

function matchesAuthError(patterns: string[] | undefined, stdout: string, stderr: string): string | undefined {
  if (!patterns?.length) return undefined
  const combined = `${stderr}\n${stdout}`
  for (const raw of patterns) {
    try {
      if (new RegExp(raw, 'i').test(combined)) return raw
    } catch {
      if (combined.toLowerCase().includes(raw.toLowerCase())) return raw
    }
  }
  return undefined
}

function stateFilePath(stores: ProjectStores, forgeId: string): string {
  return join(stores.meshonalDir, 'runs', '.gitforge-state', `${forgeId}.json`)
}

export async function pollGitForgeOnce(
  stores: ProjectStores,
  config: GitForgeConfig,
  options: M3Callbacks,
  runner: GitForgeCliRunner = defaultGitForgeRunner,
  now = () => new Date(),
): Promise<GitForgePollReport> {
  validateGitForgeConfig(config)
  const file = stateFilePath(stores, config.id)
  return withFileLock(file, () => pollLocked(stores, config, options, runner, now, file))
}

async function pollLocked(stores: ProjectStores, config: GitForgeConfig, options: M3Callbacks, runner: GitForgeCliRunner, now: () => Date, file: string): Promise<GitForgePollReport> {
  const state: ForgeStateFile = (await readJsonFile<ForgeStateFile>(file)) ?? { version: 1, repos: {} }
  const report: GitForgePollReport = { forgeId: config.id, initializedRepos: [], processed: 0, replied: 0 }
  if (state.pausedReason) {
    report.pausedReason = state.pausedReason
    return report
  }

  const timeoutMs = Math.min(30, Math.max(3, config.timeoutSec ?? 15)) * 1000
  const { env, secrets } = buildCliEnv(config)
  const redact = createRedactor(secrets)
  const botLogin = config.botLogin.toLowerCase()
  const nowIso = now().toISOString()
  const persist = () => writeFileAtomic(file, JSON.stringify(state, null, 2))

  for (const binding of config.bindings) {
    const repoState = state.repos[binding.repo]
    const since = repoState?.lastPollAt ?? nowIso
    const vars = { repo: binding.repo, since, user: config.botLogin }
    const pollCmd = config.poll.cmd.map(arg => substituteArg(arg, vars))
    const res = await runner({ cmd: pollCmd, env, timeoutMs })
    const authHit = res.exitCode === 0 ? undefined : matchesAuthError(config.authErrorPatterns, res.stdout, res.stderr)
    if (authHit) {
      state.pausedReason = `鉴权失败（命中 ${authHit}）：${redact(res.stderr || res.stdout).slice(0, 200)}`
      report.pausedReason = state.pausedReason
      break
    }
    if (res.exitCode !== 0) continue

    let parsed: unknown
    try { parsed = JSON.parse(res.stdout) } catch { continue }
    const rawItems = dotGet(parsed, config.poll.itemsPath)
    if (!Array.isArray(rawItems)) continue

    // 首次接入仓库仅记录已有评论水位线，不重放历史评论，避免上线瞬间误触大批旧任务。
    if (!repoState) {
      const initialIds = rawItems
        .map(item => asString(dotGet(item, config.poll.fields.id)))
        .filter((id): id is string => Boolean(id))
        .slice(-MAX_SEEN_IDS)
      state.repos[binding.repo] = { lastPollAt: nowIso, seenIds: initialIds }
      report.initializedRepos.push(binding.repo)
      continue
    }

    const seen = new Set(repoState.seenIds)
    const pending = repoState.pending ??= []
    for (const item of rawItems) {
      const id = asString(dotGet(item, config.poll.fields.id))
      const number = asString(dotGet(item, config.poll.fields.number))
      const authorId = asString(dotGet(item, config.poll.fields.authorId))
      const authorLogin = asString(dotGet(item, config.poll.fields.authorLogin))?.toLowerCase()
      const body = asString(dotGet(item, config.poll.fields.body))
      const kind = asString(dotGet(item, config.poll.fields.kind)) ?? (config.termPr === 'MR' ? 'mr' : 'issue')
      const url = asString(dotGet(item, config.poll.fields.url))
      if (!id || !number || !authorId || !body || seen.has(id)) continue
      if (authorLogin === botLogin || /<!-- meshonal:gitforge:[^\n]+ -->\s*$/.test(body)) continue

      const memberId = binding.members[authorId] ?? (authorLogin ? binding.members[authorLogin] : undefined)
      if (!memberId) continue
      const command = commandFrom(body, botLogin)
      if (!command) continue

      const requestId = `gitforge:${config.id}:${binding.repo}:${id}`
      const dispatched = await dispatchGitForgeCommand({
        stores,
        memberId,
        command,
        requestId,
        mode: config.mode,
        sourceLabel: `${config.name} (${binding.repo}#${number})`,
        options,
        contextSummary: url ? `来源：${url}` : `来源：${binding.repo} #${number}`,
      })
      report.processed++

      if (config.comment && SAFE_ARG_RE.test(number) && SAFE_ARG_RE.test(kind)) {
        const marker = `<!-- meshonal:gitforge:${config.id}:${randomUUID()} -->`
        const safeText = redactSecretLeaks(dispatched.replyText).text.slice(0, 12_000)
        pending.push({ id, number, kind, memberId, body: `${binding.privateReplies ? safeText : '空间管家已处理这条消息，已在项目空间记录回复。'}\n\n${marker}` })
      }
      seen.add(id)
      repoState.seenIds.push(id)
      // 先落盘待投递回执，再前移水位线；失败重试不重新执行评论指令。
      await persist()
    }
    if (config.comment) for (const reply of [...pending]) {
      const marker = reply.body.split('\n').at(-1)
      const delivered = marker && rawItems.some(item => asString(dotGet(item, config.poll.fields.number)) === reply.number
        && asString(dotGet(item, config.poll.fields.body))?.trimEnd().endsWith(marker))
      if (!delivered) {
        const allowed = Object.values(binding.members).includes(reply.memberId) && stores.config.members?.some(member => member.id === reply.memberId && member.role !== 'viewer')
        if (!allowed) continue
        try {
          const selected = await connectionCredential(stores, {
            id: config.id, action: ['mr', 'pr', 'pull_request'].includes(reply.kind) ? 'comment_pr' : 'comment_issue',
            role: 'steward', responsibleUser: reply.memberId, resource: `${binding.repo}#${reply.number}`,
          })
          const credentials: Record<string, string> | undefined = selected && (selected.connection.kind === 'github' ? { GH_TOKEN: selected.credential.token, GH_ENTERPRISE_TOKEN: selected.credential.token, GITHUB_TOKEN: selected.credential.token, GITHUB_ENTERPRISE_TOKEN: selected.credential.token }
            : selected.connection.kind === 'gitlab' ? { GITLAB_TOKEN: selected.credential.token, GLAB_TOKEN: selected.credential.token } : undefined)
          if (selected && !credentials) continue
          const commentVars = { repo: binding.repo, number: reply.number, mr: reply.number, pr: reply.number, kind: reply.kind, user: config.botLogin, body: reply.body }
          const cmd = config.comment.cmd.map(arg => substituteArg(arg, commentVars))
          const res = await runner({ cmd, env: { ...env, ...credentials }, timeoutMs, ...(config.comment.stdinBody !== false ? { stdin: reply.body } : {}) })
          if (res.exitCode !== 0) continue
          report.replied++
        } catch { continue }
      }
      pending.splice(pending.indexOf(reply), 1)
      await persist()
    }
    repoState.lastPollAt = nowIso
    if (repoState.seenIds.length > MAX_SEEN_IDS) {
      repoState.seenIds = repoState.seenIds.slice(-MAX_SEEN_IDS)
    }
  }

  await persist()
  return report
}

export class GitForgeCliManager {
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly busy = new Set<string>()
  private closed = false

  constructor(
    private readonly spaces: () => ProjectStores[],
    private readonly options: M3Callbacks,
    private readonly runner: GitForgeCliRunner = defaultGitForgeRunner,
  ) {}

  sync(): void {
    if (this.closed) return
    const activeKeys = new Set<string>()
    for (const space of this.spaces()) {
      const spId = spaceId(space)
      for (const forge of space.config.gitForges ?? []) {
        if (!forge.enabled) continue
        const key = `${spId}:${forge.id}`
        activeKeys.add(key)
        if (this.timers.has(key)) continue
        const intervalMs = Math.max(15, forge.pollIntervalSec ?? 60) * 1000
        const run = async () => {
          if (this.closed || this.busy.has(key)) return
          this.busy.add(key)
          try {
            const fresh = await openProject(space.projectDir)
            const current = fresh.config.gitForges?.find(item => item.id === forge.id && item.enabled)
            if (current) await pollGitForgeOnce(fresh, current, this.options, this.runner)
          } catch (error) {
            process.stderr.write(`Git Forge 轮询异常（${key}）：${error instanceof Error ? error.message : String(error)}\n`)
          } finally {
            this.busy.delete(key)
          }
        }
        const timer = setInterval(() => { void run() }, intervalMs)
        timer.unref()
        this.timers.set(key, timer)
      }
    }
    for (const [key, timer] of this.timers) {
      if (!activeKeys.has(key)) {
        clearInterval(timer)
        this.timers.delete(key)
      }
    }
  }

  close(): void {
    this.closed = true
    for (const timer of this.timers.values()) clearInterval(timer)
    this.timers.clear()
  }
}
