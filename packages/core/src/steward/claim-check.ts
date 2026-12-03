import type { DeviceTaskClaimCheck } from '../api.js'
import type { HarnessEvent } from '../types.js'

const CLAIM_PATTERNS: ReadonlyArray<{ kind: 'tests_passed' | 'committed' | 'pr_opened'; re: RegExp }> = [
  { kind: 'tests_passed', re: /(?:(?:全部|所有)?(?:单测|测试|tests?)\s*(?:已|均|全部)?(?:通过|passed|green)|all\s+\d*\s*tests?\s+pass(?:ed)?)/i },
  { kind: 'committed', re: /(?:已(?:经)?\s*commit|已提交(?:代码|更改| commit)?|committed\s+(?:the\s+)?changes)/i },
  { kind: 'pr_opened', re: /(?:已(?:创建|打开|提交)\s*PR|opened\s+(?:a\s+)?(?:pull request|PR))/i },
]

/**
 * 非 DAG 作业收尾主张核实（docs/design/36 §7、40 §3.5）：
 * 核对 Agent 最终回复里“测试通过 / 已提交 / 已开 PR”这类强主张是否在真实工具调用事件或产物中有据可查。
 */
export function verifyDeviceTaskClaims(input: {
  finalText: string
  events: HarnessEvent[]
  gitDiff?: string
}): DeviceTaskClaimCheck {
  const toolCalls = input.events.filter(
    (e): e is Extract<HarnessEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.phase !== 'start',
  )
  const ranOkTest = toolCalls.some(
    (t) => t.ok !== false && /\b(vitest|jest|pytest|go\s+test|cargo\s+test|npm\s+(?:run\s+)?test|pnpm\s+test|unittest)\b/i.test(`${t.tool} ${t.input}`),
  )
  const ranOkCommit = toolCalls.some(
    (t) => t.ok !== false && /\bgit\s+commit\b/i.test(`${t.tool} ${t.input}`),
  )
  const ranOkPr =
    toolCalls.some((t) => t.ok !== false && /\b(gh\s+pr\s+create|glab\s+mr\s+create|create_pull_request)\b/i.test(`${t.tool} ${t.input}`)) ||
    /https?:\/\/[^\s)]+\/(?:pull|merge_requests)\/\d+/i.test(input.finalText)

  const claims: DeviceTaskClaimCheck['claims'] = []
  for (const { kind, re } of CLAIM_PATTERNS) {
    const m = re.exec(input.finalText)
    if (!m) continue
    if (kind === 'tests_passed') {
      claims.push({
        kind,
        snippet: m[0],
        verified: ranOkTest,
        ...(ranOkTest ? {} : { reason: '事件流中未观测到退出码 0 的测试执行工具调用' }),
      })
    } else if (kind === 'committed') {
      claims.push({
        kind,
        snippet: m[0],
        verified: ranOkCommit,
        ...(ranOkCommit ? {} : { reason: '事件流中未观测到成功的 git commit 执行记录' }),
      })
    } else {
      claims.push({
        kind,
        snippet: m[0],
        verified: ranOkPr,
        ...(ranOkPr ? {} : { reason: '未观测到 PR 创建工具调用或有效 PR 链接' }),
      })
    }
  }

  return {
    ok: claims.every((c) => c.verified),
    claims,
  }
}

/**
 * 构造轻量跨 Harness 交接摘要 / 重试打回交接卡（docs/design/36 §7、40 §3.3），严格控在 <=800 字内。
 */
export function buildHandoffSummary(input: {
  goal: string
  fromHarness?: string
  toHarness?: string
  changedFiles?: string[]
  verifiedFacts?: string[]
  previousFailure?: string
  nextSteps?: string[]
  worktreePath?: string
}): string {
  const parts: string[] = [
    input.fromHarness && input.toHarness
      ? `【交接摘要】${input.fromHarness} → ${input.toHarness}`
      : '【交接摘要】上一轮执行要点',
    `- 目标：${input.goal.replace(/\s+/g, ' ').trim().slice(0, 160)}`,
  ]
  if (input.worktreePath) parts.push(`- 工作区：${input.worktreePath}`)
  if (input.changedFiles?.length) {
    parts.push(`- 已改文件（${input.changedFiles.length}）：${input.changedFiles.slice(0, 8).join(', ')}${input.changedFiles.length > 8 ? '…' : ''}`)
  }
  if (input.verifiedFacts?.length) {
    parts.push(`- 已核实：${input.verifiedFacts.slice(0, 4).join('；')}`)
  }
  if (input.previousFailure?.trim()) {
    parts.push(`- 上轮卡点：${input.previousFailure.replace(/\s+/g, ' ').trim().slice(0, 180)}`)
  }
  if (input.nextSteps?.length) {
    parts.push(`- 建议下一步：${input.nextSteps.slice(0, 4).join('；')}`)
  }
  return parts.join('\n').slice(0, 800)
}
