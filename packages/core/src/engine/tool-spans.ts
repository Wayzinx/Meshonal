import type { HarnessEvent } from '../types.js'

type ToolCall = Extract<HarnessEvent, { type: 'tool_call' }>

/** 事件经管道到达会晚一点，两头各放宽这么多；放宽只会让判断更保守，不会放过 agent 的写入。 */
const SLACK_MS = 2_000

// 转到后台的命令在调用结束后还会继续写文件；认不准的一律算在跑
const BACKGROUND_INPUT = /"run_in_background"\s*:\s*true|\b(?:nohup|setsid|disown)\b|(?<![&>|<\\])&(?=[\s;)"'`}\\]|$)/
const BACKGROUND_OUTPUT = /background(?:ed)?\b[^\n]{0,40}\bID\b/i

/**
 * 一次执行里"有工具在跑"的时间段。agent 只能通过工具写文件，
 * 所以改动时刻不落在任何一段里的，不是它写的。
 */
export class ToolSpans {
  private readonly running = new Map<string, number>()
  private readonly done: Array<{ start: number; end: number }> = []
  private background = Infinity
  /** 有的调用不知道什么时候开始（如 Codex 事后补报的子 agent）：时间段不全，不能拿来排除。 */
  private partial = false

  add(call: ToolCall, at: number): void {
    const start = call.callId ? this.running.get(call.callId) : undefined
    if (!call.callId || !call.phase || (call.phase === 'end' && start === undefined)) { this.partial = true; return }
    if (call.phase === 'start') this.running.set(call.callId, start ?? at)
    else {
      this.running.delete(call.callId)
      this.done.push({ start: start!, end: at })
    }
    if (BACKGROUND_INPUT.test(call.input) || (call.output && BACKGROUND_OUTPUT.test(call.output))) this.background = Math.min(this.background, start ?? at)
  }

  /** 能确定这些时刻都没有工具在跑；说不准时答否。 */
  idleAt(times: number[]): boolean {
    if (this.partial) return false
    const starts = [...this.running.values(), this.background]
    return times.every((at) => starts.every((start) => at < start - SLACK_MS)
      && this.done.every(({ start, end }) => at < start - SLACK_MS || at > end + SLACK_MS))
  }
}
