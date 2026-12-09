export interface LivePhaseInput {
  live: boolean
  text: string
  hasThinking: boolean
  toolCount: number
  hasRunningTool: boolean
  textGrowing: boolean
  /** 工具开始之前就已经存在的过渡句（例如「我去查一下。」），在被新正文替换前保持在活动组上方。 */
  preambleText?: string
  /** 已经观察到正文在工具之后继续增长（确认为工具后的正式回答，不再按中途过渡句判断）。 */
  seenTextAfterTools?: boolean
}

export interface LivePhase {
  /** 活动组是否处于进行态（显示动态打字机与跟随高光，不提前收拢为过去式「已查看」）。 */
  activityActive: boolean
  /** 当前正文属于工具调用前的过渡说明，应排在活动组上方并弱化为过程句。 */
  textBeforeActivity: boolean
  /** 正文末尾是否显示流式打字光标（只在文字确实正在吐出时显示，停顿或执行工具时收起）。 */
  showTextCaret: boolean
  /** 底部兜底实时状态行（只在无活动组承接且正文未在吐字时出现，避免双活态冲突）。 */
  showLiveStatus: boolean
}

export function isMidstreamPreambleCandidate(
  input: Pick<LivePhaseInput, 'live' | 'text' | 'hasThinking' | 'toolCount' | 'hasRunningTool' | 'textGrowing' | 'seenTextAfterTools'>,
): boolean {
  const trimmed = input.text.trim()
  if (!input.live || !trimmed || input.toolCount === 0 || input.seenTextAfterTools) return false
  if (input.hasRunningTool) return true
  // 刷新或切换会话中途接入时：已有工具调用、尚未产生归档思考摘要、正文已停顿且为单行短过渡句
  return !input.textGrowing && !input.hasThinking && trimmed.length <= 80 && !trimmed.includes('\n')
}

export function resolveLivePhase(input: LivePhaseInput): LivePhase {
  const hasActivity = input.hasThinking || input.toolCount > 0
  if (!input.live) {
    return {
      activityActive: false,
      textBeforeActivity: false,
      showTextCaret: false,
      showLiveStatus: false,
    }
  }
  const hasText = input.text.trim().length > 0
  const isPreamble =
    hasText &&
    input.toolCount > 0 &&
    ((input.preambleText !== undefined && input.preambleText === input.text) || isMidstreamPreambleCandidate(input))

  // 有工具执行中，或尚无正式回答（无正文 / 正文仅是工具前过渡句）：由活动组统一承载实时态，避免在正文上下反复跳动
  const activityActive = hasActivity && (!hasText || input.hasRunningTool || isPreamble)
  const showTextCaret = hasText && input.textGrowing && !input.hasRunningTool && !isPreamble
  const showLiveStatus = !activityActive && !showTextCaret

  return {
    activityActive,
    textBeforeActivity: isPreamble,
    showTextCaret,
    showLiveStatus,
  }
}

export function fmtElapsedSecs(secs: number): string {
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`
}
