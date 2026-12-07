import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { StewardError, type StewardDirectTurn, type StewardMessage, type StewardRuntime, type StewardStore, type UserDevice } from '@meshonal/core'
import type { AccountDevices } from './account-devices.js'
import { cancelTeamJob, enqueueTeamJob, subscribeTeamJobEvents, subscribeTeamJobSettled, teamJobs, type TeamJobView } from './team-hub.js'

/** 和 enqueueTeamJob 的 64 KiB 上限留出余量。 */
const PROMPT_BYTES = 60 * 1024
const HISTORY_BYTES = 24 * 1024
const ATTACHMENT_BYTES = 24 * 1024
const TURN_TIMEOUT_MS = 30 * 60_000
/** 设备掉线时租约要 30 秒才过期，过期只在有人读队列时结算：定期读一次，别让这一轮永远挂着。 */
const SETTLE_CHECK_MS = 5000

/**
 * 设备上确定能续原会话的 Agent：Claude Code（--resume）。设备上的 Codex 跑的是临时沙箱会话，带 sessionId 会被拒；
 * ACP 的 Agent 不支持 session/resume 时 Link 会另开新会话，只发新话前文就丢了。这些一律每轮带前文。
 */
const RESUMABLE = /^claude-code(?:\.|$)/
/** Link 只能对这两个强制只读（Claude Code 只给读文件的工具，Codex 用只读沙箱）。 */
const READ_ONLY = new Set(['claude-code', 'codex'])

interface SessionState { sessionId?: string; harness: string; device: string }
const stateFile = (threadId: string) => `device-sessions/${threadId}.json`
const bytes = (text: string) => Buffer.byteLength(text)

function clip(text: string, max: number, fromEnd = false): string {
  if (bytes(text) <= max) return text
  const buffer = Buffer.from(text)
  return fromEnd ? `…${buffer.subarray(buffer.length - max).toString('utf8').replace(/^�+/, '')}` : `${buffer.subarray(0, max).toString('utf8').replace(/�+$/, '')}…`
}

/** Agent 续不上原会话（没报 sessionId，或换了 Agent）时，把前面的对话带上，让它接着说。 */
function transcript(history: StewardMessage[]): string {
  const turns = history
    .filter(message => (message.role === 'user' || message.role === 'steward') && message.text.trim())
    .map(message => `${message.role === 'user' ? '我' : '你'}：${message.text.trim()}`)
  return clip(turns.join('\n\n'), HISTORY_BYTES, true)
}

export function devicePrompt(turn: Pick<StewardDirectTurn, 'text' | 'history' | 'attachments'>, resume: boolean): string {
  const attachments = (turn.attachments ?? []).map(file => `附件 ${file.name}：\n\`\`\`\n${file.content}\n\`\`\``).join('\n\n')
  const now = [turn.text, attachments && clip(attachments, ATTACHMENT_BYTES)].filter(Boolean).join('\n\n')
  const before = resume ? '' : transcript(turn.history)
  const prompt = before ? `下面是我们这次会话前面的对话，接着它继续：\n\n${before}\n\n---\n\n${now}` : now
  return clip(prompt, PROMPT_BYTES)
}

function settled(hub: ReturnType<AccountDevices['hub']>, ownerId: string, jobId: string, signal: AbortSignal): Promise<TeamJobView> {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (job: TeamJobView) => {
      if (done) return
      done = true
      off()
      resolve(job)
    }
    const off = subscribeTeamJobSettled(hub, jobId, finish)
    // 停止时作业由调用方取消；这里不再等设备回执，免得取消没送到时一直挂着
    signal.addEventListener('abort', () => {
      if (done) return
      done = true
      off()
      reject(new StewardError(499, '已停止'))
    }, { once: true })
    void (async () => {
      while (!done && !signal.aborted) {
        await delay(SETTLE_CHECK_MS, undefined, { signal }).catch(() => {})
        if (done || signal.aborted) return
        const job = (await teamJobs(hub, ownerId).catch(() => [])).find(item => item.id === jobId)
        if (job && job.status !== 'queued' && job.status !== 'running') finish(job)
        else if (!job) {
          done = true
          off()
          reject(new StewardError(409, '设备上的这一轮不见了（设备可能被移除或重新配对），请重试'))
        }
      }
    })()
  })
}

/**
 * 设备会话的运行时（docs/design/46 §6）：每一轮是设备上的一次作业，Agent 能续会话就续（sessionId），
 * 续不上就带前文；事件实时转给会话；停止就是取消作业，下一轮仍续同一个会话。
 */
export function deviceSessions(devices: AccountDevices, ownerId: string, store: StewardStore) {
  const hub = devices.hub(ownerId)
  const check = async (runtime: StewardRuntime): Promise<UserDevice> => {
    const device = await devices.device(ownerId, runtime.device!)
    if (!device) throw new StewardError(404, '设备不存在或已移除，请换一台设备开新会话')
    const agent = device.agents?.find(item => item.harness === runtime.harness)
    if (device.agents?.length && !agent) throw new StewardError(409, `${device.displayName} 上没有 ${runtime.harness}`)
    const directory = runtime.dir ? device.dirs?.find(dir => dir.id === runtime.dir) : undefined
    if (runtime.dir && !directory) throw new StewardError(409, `${device.displayName} 未上报此工作目录，请重新选择或在设备上恢复目录授权`)
    if (runtime.workspace === 'worktree' && directory && !directory.git) throw new StewardError(409, '所选工作目录不是 Git 仓库，不能用独立 worktree')
    if (runtime.readOnly && !READ_ONLY.has(runtime.harness!)) throw new StewardError(409, `${agent?.displayName ?? runtime.harness} 不能强制只读，请换 Claude Code 或 Codex，或去掉只读`)
    if (device.status === 'online' && runtime.model !== undefined && (!runtime.model.trim() || !agent?.models?.includes(runtime.model)))
      throw new StewardError(409, `${device.displayName} 未上报这个模型，请选择该设备上可用的模型或默认模型`)
    return device
  }
  return async (runtime: StewardRuntime) => {
    await check(runtime)
    return {
      direct: async (turn: StewardDirectTurn) => {
        const device = await check(runtime)
        const agent = device.agents?.find(item => item.harness === runtime.harness)
        if (device.status !== 'online') throw new StewardError(409, `${device.displayName} 不在线：在这台设备上启动 Link 后再发`)
        if (agent && !agent.available) throw new StewardError(409, `${device.displayName} 上的 ${agent.displayName ?? agent.harness} 用不了：${agent.reason ?? '请先在设备上安装并登录'}`)
        const state = await store.read<SessionState>(stateFile(turn.threadId))
        // 换了 Agent 或设备（不该发生，防一手）就不续旧会话
        const resumable = RESUMABLE.test(runtime.harness!)
        const resume = resumable && state?.sessionId && state.harness === runtime.harness && state.device === device.id ? state.sessionId : undefined
        const id = `session-${randomUUID()}`
        let sessionId = resume
        const offEvents = subscribeTeamJobEvents(hub, id, event => {
          if (event.type === 'started' && event.sessionId) sessionId = event.sessionId
          turn.onEvent(event)
        })
        const remember = () => resumable && sessionId && sessionId !== state?.sessionId
          ? store.write(stateFile(turn.threadId), { sessionId, harness: runtime.harness!, device: device.id } satisfies SessionState).catch(() => {})
          : undefined
        const stop = () => void cancelTeamJob(hub, id, '已停止：你打断了这一轮', ownerId).catch(() => {})
        try {
          await enqueueTeamJob(hub, {
            id,
            nodeId: device.id,
            harness: runtime.harness!,
            prompt: devicePrompt(turn, Boolean(resume)),
            actorId: ownerId,
            personalActor: true,
            workspace: runtime.workspace === 'worktree' ? 'worktree' : 'shared',
            ...(runtime.readOnly ? { readOnly: true } : {}),
            ...(runtime.dir ? { dir: runtime.dir } : {}),
            sessionKey: turn.threadId,
            ...(resume ? { sessionId: resume } : {}),
            ...(runtime.model ? { model: runtime.model } : {}),
            ...(runtime.effort ? { effort: runtime.effort } : {}),
            timeoutMs: TURN_TIMEOUT_MS,
          })
          if (turn.signal.aborted) stop()
          else turn.signal.addEventListener('abort', stop, { once: true })
          const job = await settled(hub, ownerId, id, turn.signal)
          sessionId = job.sessionId ?? sessionId
          if (job.status === 'failed') throw new StewardError(502, job.result ?? '设备上的 Agent 没有完成这一轮')
          const footnote = job.changedFiles?.length
            ? `改动了 ${job.changedFiles.length} 个文件（在这个会话的独立 worktree 里，没有合并）：${job.changedFiles.slice(0, 8).map(file => `\`${file}\``).join('、')}${job.changedFiles.length > 8 ? ' 等' : ''}`
            : undefined
          return { text: job.finalText ?? job.result ?? '', ...(footnote ? { footnote } : {}) }
        } finally {
          turn.signal.removeEventListener('abort', stop)
          offEvents()
          await remember()
        }
      },
    }
  }
}
