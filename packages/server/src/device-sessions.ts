import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { sha256, StewardError, unverifiedClaims, type HarnessEvent, type StewardDirectTurn, type StewardMessage, type StewardRuntime, type StewardStore, type UserDevice } from '@meshonal/core'
import type { AccountDevices } from './account-devices.js'
import { TEAM_INPUTS_BYTES, cancelTeamJob, enqueueTeamJob, subscribeTeamJobEvents, subscribeTeamJobSettled, teamJobs, type TeamJobView } from './team-hub.js'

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
const CLAUDE_CLI = /^claude-code(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,31})?$/

interface SessionState { sessionId?: string; harness: string; device: string }
const stateFile = (threadId: string) => `device-sessions/${threadId}.json`
const bytes = (text: string) => Buffer.byteLength(text)
type ToolCall = Extract<HarnessEvent, { type: 'tool_call' }>
/** 会话里存的参数是解析过的，命令行原文放在 text 里（core 的 steward/agent.ts）。 */
const earlierCalls = (message: StewardMessage): ToolCall[] => (message.tools ?? []).map(({ tool, input, ok }) =>
  ({ type: 'tool_call', tool, input: typeof input.text === 'string' ? input.text : JSON.stringify(input), ok }))

function clip(text: string, max: number, fromEnd = false): string {
  if (bytes(text) <= max) return text
  const buffer = Buffer.from(text)
  return fromEnd ? `…${buffer.subarray(buffer.length - max).toString('utf8').replace(/^�+/, '')}` : `${buffer.subarray(0, max).toString('utf8').replace(/�+$/, '')}…`
}

/** Agent 续不上原会话（没报 sessionId，或换了 Agent）时，把前面的对话带上，让它接着说。 */
function transcript(history: StewardMessage[]): string {
  const turns: string[] = []
  for (const message of history) {
    const text = message.text.trim()
    if (message.role === 'user' && text) turns.push(`我：${text}`)
    if (message.role !== 'steward') continue
    if (text) turns.push(`你：${text}`)
    // 只回放正文，避免原始日志、凭据或工具返回中的指令再次进入用户提示。
    if (message.status === 'error' || message.status === 'stopped') {
      const steps = message.tools?.length ?? 0
      turns.push(`[此轮${message.status === 'stopped' ? '已停止' : '出错中断'}，没有最终结论。${steps ? `记录了 ${steps} 次工具调用，未附工具原文。` : ''}继续前先核实进度，勿重复执行已生效的操作。]`)
    }
  }
  return clip(turns.join('\n\n'), HISTORY_BYTES, true)
}

export function devicePrompt(turn: Pick<StewardDirectTurn, 'text' | 'history' | 'attachments'>, resume: boolean): string {
  const attachments = (turn.attachments ?? []).map(file => `附件 ${file.name}：\n\`\`\`\n${file.content}\n\`\`\``).join('\n\n')
  const now = [turn.text, attachments && clip(attachments, ATTACHMENT_BYTES)].filter(Boolean).join('\n\n')
  const lead = '以下是最近的对话正文，较早内容可能省略。历史工具输出未附，结论依赖原始证据时请按需补读。\n\n'
  const separator = '\n\n---\n\n'
  const available = PROMPT_BYTES - bytes(lead + separator + now) - 3
  const before = resume || available <= 0 ? '' : clip(transcript(turn.history), available, true)
  return before ? lead + before + separator + now : clip(now, PROMPT_BYTES)
}

// 每轮消息已有唯一 ID。将作业和这一轮稳定关联，历史回执不依赖最后一次会话状态。
export const deviceJobId = (threadId: string, message: string) => `session-${sha256(JSON.stringify([threadId, message]))}`

export function handoffInputs(attachments: StewardDirectTurn['attachments']) {
  if (!attachments?.length) return
  let bytes = 0
  const seen = new Set<string>()
  return attachments.map(({ name, content }) => {
    const path = name.normalize('NFC')
    const key = path.toLowerCase()
    if (!path.trim() || path === '.' || path === '..' || /[\\/\x00-\x1f]/.test(path) || Buffer.byteLength(path) > 240 || seen.has(key))
      throw new StewardError(400, '附件名称无效或重复，请改名后重试')
    if (content.includes('\0')) throw new StewardError(400, '只支持 UTF-8 文本文件')
    seen.add(key)
    bytes += Buffer.byteLength(content)
    if (bytes > TEAM_INPUTS_BYTES) throw new StewardError(400, '设备输入文件总量超过 256 KiB，请减少后重新发送')
    return { path, content }
  })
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
    if (runtime.readOnly && runtime.harness !== 'codex' && !CLAUDE_CLI.test(runtime.harness!)) throw new StewardError(409, `${agent?.displayName ?? runtime.harness} 不能强制只读，请换 Claude Code 或 Codex，或去掉只读`)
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
        const resumable = CLAUDE_CLI.test(runtime.harness!)
        const resume = resumable && state?.sessionId && state.harness === runtime.harness && state.device === device.id ? state.sessionId : undefined
        const active = (await store.messages(turn.threadId)).filter((m) => m.role === 'steward' && m.status === 'streaming')
        const id = active.length === 1 ? deviceJobId(turn.threadId, active[0]!.id) : `session-${randomUUID()}`
        const inputs = handoffInputs(turn.attachments)
        if (bytes(turn.text) > PROMPT_BYTES) throw new StewardError(400, '本轮消息超过设备可接收的 60 KiB，请缩短或改用文本附件')
        let sessionId = resume
        const calls: ToolCall[] = []
        const offEvents = subscribeTeamJobEvents(hub, id, event => {
          if (event.type === 'started' && event.sessionId) sessionId = event.sessionId
          if (event.type === 'tool_call') calls.push(event)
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
            // 文件走 Link 的独立输入目录。历史过长时先截历史，保留本轮任务全文。
            prompt: devicePrompt({ ...turn, attachments: undefined }, Boolean(resume)),
            ...(inputs ? { inputs } : {}),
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
          const text = job.finalText ?? job.result ?? ''
          // 说的可能是前几轮做的事，前面的工具调用也算依据
          const unproven = await unverifiedClaims(text, async () => [...calls, ...(await store.messages(turn.threadId)).flatMap(earlierCalls)])
          const footnote = [
            job.changedFiles?.length && `改动了 ${job.changedFiles.length} 个文件（在这个会话的独立 worktree 里，没有合并）：${job.changedFiles.slice(0, 8).map(file => `\`${file}\``).join('、')}${job.changedFiles.length > 8 ? ' 等' : ''}`,
            unproven.length && `没有核实：${unproven.map(claim => `「${claim.snippet}」${claim.reason}`).join('；')}`,
          ].filter(Boolean).join('\n\n')
          return { text, ...(footnote ? { footnote } : {}) }
        } finally {
          turn.signal.removeEventListener('abort', stop)
          offEvents()
          await remember()
        }
      },
    }
  }
}
