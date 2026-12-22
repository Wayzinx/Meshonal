import { describe, expect, it, vi } from 'vitest'
import { buildHandoffSummary, unverifiedClaims, verifyDeviceTaskClaims } from './claim-check.js'

const bash = (command: string, ok = true) => ({ tool: 'Bash', input: JSON.stringify({ command, description: '跑测试并提交' }), ok, phase: 'end' as const })
const codex = (input: string, ok = true) => ({ tool: 'command_execution', input, ok })
const kinds = (finalText: string) => verifyDeviceTaskClaims({ finalText, events: [] }).claims.map((claim) => claim.kind)
const proven = (finalText: string, events: Parameters<typeof verifyDeviceTaskClaims>[0]['events']) => verifyDeviceTaskClaims({ finalText, events }).ok

describe('收尾发言核对（docs/design/50 §9）', () => {
  it('说了测试通过、已提交、已开 PR，工具调用里却没有对应的命令', () => {
    const check = verifyDeviceTaskClaims({ finalText: '修改完成，全部测试已通过，代码已提交，已创建 PR。', events: [{ tool: 'Read', input: '{"file_path":"src/a.test.ts"}', ok: true, phase: 'end' }] })
    expect(check).toEqual({ ok: false, claims: [
      { kind: 'tests_passed', snippet: '全部测试已通过', verified: false, reason: '工具调用里没有跑成功的测试命令' },
      { kind: 'committed', snippet: '代码已提交', verified: false, reason: '工具调用里没有成功的提交命令' },
      { kind: 'pr_opened', snippet: '已创建 PR', verified: false, reason: '没有找到创建 PR 的工具调用，也没有给链接' },
    ] })
  })

  it.each([
    ['Claude Code 的 JSON 参数', [bash('cd /repo && npx vitest run src'), bash('git -C /repo commit -m "fix"')]],
    ['Codex 的命令行', [codex(`/bin/zsh -lc 'cd /repo && python3 start_test.py --use-tos | tail -5'`), codex('git commit -am fix')]],
    ['Antigravity 的参数名', [{ tool: 'exec', input: '{"CommandLine":"pytest -q","WaitMsBeforeAsync":500}', ok: true }, { tool: 'acp_tool', input: '{"commands":[{"cmd":"git status"},{"cmd":"git commit -m fix"}],"cwd":"/repo"}', ok: true }]],
    ['MCP 工具', [{ tool: 'mcp__ci__run_tests', input: '{"suite":"unit"}', ok: true }, codex('git merge --no-ff fix')]],
  ])('有成功的命令就算有依据：%s', (_name, events) => {
    expect(proven('全部测试已通过，并已提交。', events)).toBe(true)
  })

  it.each([
    ['命令失败了', [bash('npm test', false)]],
    ['只开始没结束', [{ ...bash('npm test'), phase: 'start' as const }]],
    ['只是进了名字带 test 的仓库', [codex(`zsh -lc 'cd /work/my_autotest && cat tests/a.test.ts | head'`)]],
    ['只改了测试文件', [{ tool: 'file_change', input: '[{"path":"src/a.test.ts","kind":"update"}]', ok: true }]],
    ['脚本放在带 test 的目录里', [codex('python3 /work/my_autotest/tools/convert.py')]],
  ])('不算跑过测试：%s', (_name, events) => {
    expect(proven('单测通过', events)).toBe(false)
  })

  // 句子都改写自真实运行的收尾发言
  it.each([
    '20 项步骤均交代状态，未将 verify-closed 视为测试通过',
    '如果测试通过，就可以合并',
    '测试通过后再提交', '请确认所有测试通过', '确保单测通过', '测试通过率 80%', '完成标准：全部测试通过',
    '回归测试通过 `start_test.py --use-tos` 执行，等待完成', '测试未通过', '还没有创建 PR', '本轮未提交、推送或外发',
    '下一步将提交代码到隔离分支', '审批单已提交', '已提交给人工确认', '归因提交已包含在当前分支', '- [ ] 测试通过',
    '> 全部测试已通过', '```\n全部测试已通过\n```', '"criterion": "用例规范检查通过，全部测试通过"',
    'Once all tests pass I will open a PR', "tests haven't passed yet", 'Make sure tests pass before merging',
  ])('否定、条件、计划、引用都不算声称：%s', (text) => {
    expect(kinds(text)).toEqual([])
  })

  it.each([
    ['129 项离线单测通过', 'tests_passed'], ['36/36 单测及规范校验均已通过', 'tests_passed'], ['（65 项单测、11 条用例收集与 catalog 重建全部通过）', 'tests_passed'],
    ['All 37 tests are passing', 'tests_passed'], ['Fixed the guard (with unit tests passing)', 'tests_passed'], ['当前应用的测试全部通过', 'tests_passed'],
    ['已提交到引擎分配的当前分支', 'committed'], ['已提交 1 项修复', 'committed'], ['已将夹具改动提交至隔离分支（HEAD `a8a747a`）', 'committed'],
    ['- 已提交 `47d68c1`', 'committed'], ['The changes have been committed', 'committed'],
    ['MR !88 已创建', 'pr_opened'], ['Opened a draft PR', 'pr_opened'],
  ])('认得出的说法：%s', (text, kind) => {
    expect(kinds(text)).toEqual([kind])
  })

  it('给了 PR 链接就能自己点开看，不再提示', () => {
    expect(proven('已创建 PR：https://github.com/acme/shop/pull/12', [])).toBe(true)
  })

  it('没有声称就不去读工具调用记录', async () => {
    const calls = vi.fn(() => [])
    expect(await unverifiedClaims('改好了登录页的按钮颜色。', calls)).toEqual([])
    expect(calls).not.toHaveBeenCalled()
    expect(await unverifiedClaims('单测通过', calls)).toMatchObject([{ kind: 'tests_passed', snippet: '单测通过' }])
  })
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
