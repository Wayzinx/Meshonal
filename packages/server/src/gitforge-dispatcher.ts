import { openProject, redactSecretLeaks, type GitForgeConfig, type ProjectStores } from '@meshonal/core'
import type { GithubCommand } from './github-wire.js'
import type { M3Callbacks } from './m3-routes.js'
import { spaceId } from './space.js'
import { enqueueTeamJob, teamJobs, teamNodes } from './team-hub.js'
import { teamRoomService } from './team-room.js'

const ADVISE_GUARD_PREFIX = '[Git 平台只读调研模式 · 仅分析给出建议，严禁未经确认直接改代码或触发写流水线]\n'

export interface GitForgeDispatchInput {
  stores: ProjectStores
  memberId: string
  command: GithubCommand
  requestId: string
  mode: GitForgeConfig['mode']
  sourceLabel: string
  options: M3Callbacks
  contextSummary?: string
}

export interface GitForgeDispatchResult {
  replyText: string
  redactedLabels: string[]
}

/** 平台无关的 Git 评论命令分发器：统一执行成员角色校验、mode 权限门控与出站凭据脱敏。 */
export async function dispatchGitForgeCommand(input: GitForgeDispatchInput): Promise<GitForgeDispatchResult> {
  const { stores, memberId, command, requestId, mode, options, contextSummary } = input
  const expectedSpace = spaceId(stores)
  const current = async () => {
    const live = await openProject(stores.projectDir)
    if (spaceId(live) !== expectedSpace || !live.config.members?.some(m => m.id === memberId && m.role !== 'viewer')) {
      throw Object.assign(new Error('成员权限或空间配置已变更'), { retryable: false })
    }
    return live
  }
  await current()

  if (mode === 'notify') {
    const raw = `已收到来自 ${input.sourceLabel} 的通知消息（当前渠道为 notify 仅通知模式，未自动触发执行）。${contextSummary ? `\n${contextSummary}` : ''}`
    const safe = redactSecretLeaks(raw)
    return { replyText: safe.text, redactedLabels: safe.labels }
  }

  if (mode === 'advise' && command.mode !== 'chat') {
    return {
      replyText: `当前 ${input.sourceLabel} 渠道处于 advise 只读建议模式，不允许执行 /${command.mode} 写操作；请改用对话咨询或由 Owner 调整渠道 mode 为 agent。`,
      redactedLabels: [],
    }
  }

  const room = teamRoomService(stores, options, { teamJobs, teamNodes, enqueueTeamJob }, current, 'github')
  const submitInput = mode === 'advise' && command.mode === 'chat'
    ? { mode: 'chat' as const, text: `${ADVISE_GUARD_PREFIX}${contextSummary ? `${contextSummary}\n` : ''}${command.text}`, requestId }
    : command.mode === 'chat' && contextSummary
      ? { mode: 'chat' as const, text: `${contextSummary}\n${command.text}`, requestId }
      : { ...command, requestId }
  const { reply } = await room.submit({ type: 'human', id: memberId }, submitInput, { operationKey: requestId })
  const safe = redactSecretLeaks(reply.text)
  return { replyText: safe.text, redactedLabels: safe.labels }
}
