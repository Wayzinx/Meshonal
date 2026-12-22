import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

type Send = (request: object) => void
type Reader = (line: Record<string, unknown>, send: Send) => string[] | undefined

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 128 && !/[\p{Cc}\u2028\u2029]/u.test(value)
}

// 只请求模型目录，不创建推理回合。交互 shell 可能输出启动提示，只处理带本次请求 ID 的响应。
async function modelProbe(bin: string, args: string[], env: NodeJS.ProcessEnv, initial: object, read: Reader, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'meshonal-catalog-'))
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
      let settled = false
      const timer = setTimeout(() => finish(), 15_000)
      const onAbort = () => finish()
      const lines = createInterface({ input: child.stdout })
      function finish(models?: string[]) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        lines.close()
        child.stdin.end()
        if (child.pid && child.exitCode === null) {
          try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill() }
        }
        if (models) resolve([...new Set(models)].slice(0, 64))
        else reject(new Error('设备未返回有效模型清单，请检查 CLI 版本和登录状态'))
      }
      const send: Send = message => { if (!settled) child.stdin.write(`${JSON.stringify(message)}\n`) }
      child.on('error', () => finish())
      child.on('close', () => finish())
      child.stdin.on('error', () => finish())
      lines.on('line', line => {
        if (settled || !line.trimStart().startsWith('{')) return
        let message: unknown
        try { message = JSON.parse(line) } catch { return }
        try {
          const models = read(object(message), send)
          if (models) finish(models)
        } catch { finish() }
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      send(initial)
    })
  } finally { await rm(cwd, { recursive: true, force: true }) }
}

export function claudeLauncherModels(bin: string, prefix: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const id = 'meshonal-models'
  return modelProbe(bin, [...prefix, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--setting-sources', env.MESHONAL_CLAUDE_SETTING_SOURCES ?? 'project,local'], env,
    { type: 'control_request', request_id: id, request: { subtype: 'initialize' } }, msg => {
      const response = object(msg.response)
      if (msg.type !== 'control_response' || response.request_id !== id) return
      const models = object(response.response).models
      if (response.subtype !== 'success' || !Array.isArray(models)) throw new Error('Claude Code 没有提供模型清单')
      // default 已由界面提供，选它时不应下发 --model default。
      return models.map(m => object(m).value).filter(validId).filter(value => value !== 'default')
    }, signal)
}

export function codexAppServerModels(bin: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const models = new Set<string>()
  const cursors = new Set<string>()
  let id = 1
  return modelProbe(bin, ['app-server'], env, {
    jsonrpc: '2.0', id, method: 'initialize', params: { clientInfo: { name: 'meshonal', title: 'Meshonal', version: '1' } },
  }, (msg, send) => {
    if (msg.id !== id || msg.method) return
    if (msg.error || !msg.result) throw new Error('Codex 目录请求失败')
    const result = object(msg.result)
    if (id === 1) send({ jsonrpc: '2.0', method: 'initialized' })
    else {
      if (!Array.isArray(result.data)) throw new Error('Codex 模型清单缺少 data')
      for (const item of result.data) {
        const row = object(item)
        const value = row.model || row.id
        if (!row.hidden && validId(value)) models.add(value)
      }
      if (!result.nextCursor || models.size >= 64) return [...models]
      if (typeof result.nextCursor !== 'string' || cursors.has(result.nextCursor) || cursors.size >= 16) throw new Error('Codex 模型分页异常')
      cursors.add(result.nextCursor)
    }
    send({ jsonrpc: '2.0', id: ++id, method: 'model/list', params: { limit: 64, cursor: result.nextCursor ?? null, includeHidden: false } })
  }, signal)
}
