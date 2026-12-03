import { describe, expect, it } from 'vitest'
import { buildHandoffSummary, verifyDeviceTaskClaims } from './claim-check.js'

describe('docs/design/40 非 DAG 主张核实与跨 Harness 交接摘要', () => {
  it('声称测试已通过但无退出码 0 的测试命令时标记 unverified', () => {
    const fake = verifyDeviceTaskClaims({
      finalText: '修改完成，全部测试已通过，代码已提交。',
      events: [{ type: 'tool_call', tool: 'read_file', input: 'src/a.ts', ok: true, phase: 'end' }],
    })
    expect(fake.ok).toBe(false)
    expect(fake.claims.map((c) => [c.kind, c.verified])).toEqual([
      ['tests_passed', false],
      ['committed', false],
    ])

    const real = verifyDeviceTaskClaims({
      finalText: '全部测试已通过并已提交。',
      events: [
        { type: 'tool_call', tool: 'bash', input: 'npx vitest run', ok: true, phase: 'end' },
        { type: 'tool_call', tool: 'bash', input: 'git commit -m "fix"', ok: true, phase: 'end' },
      ],
    })
    expect(real.ok).toBe(true)
  })

  it('生成 <=800 字结构化交接摘要', () => {
    const summary = buildHandoffSummary({
      goal: '完成登录态续期修复',
      fromHarness: 'claude-code',
      toHarness: 'codex',
      changedFiles: ['src/auth.ts', 'src/auth.test.ts'],
      previousFailure: 'token 刷新并发竞争导致 401',
      nextSteps: ['补单测', '跑回归'],
    })
    expect(summary).toContain('claude-code → codex')
    expect(summary).toContain('src/auth.ts')
    expect(summary.length).toBeLessThanOrEqual(800)
  })
})
