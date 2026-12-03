import { expect, it } from 'vitest'
import { scanGateEdits, summarizeGateEdits } from './gate-edit.js'

/** 拼一个最小的 unified diff：lines 里 '+' / '-' / ' ' 开头。 */
function file(path: string, lines: string[], options: { deleted?: boolean; start?: number } = {}): string {
  const head = options.deleted
    ? [`diff --git a/${path} b/${path}`, 'deleted file mode 100644', `--- a/${path}`, '+++ /dev/null']
    : [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`]
  return [...head, `@@ -1,${lines.length} +${options.start ?? 1},${lines.length} @@`, ...lines].join('\n')
}
const rules = (patch: string) => scanGateEdits(patch).map((finding) => [finding.rule, finding.path, finding.line])

it('T1：新增 skip / only / xit，删除用例，删除整个测试文件', () => {
  const patch = [
    file('src/a.test.ts', [' describe(\'a\', () => {', "+  it.skip('works', () => {})", "+  xit('other', () => {})", "-  it('gone', () => { expect(1).toBe(1) })", ' })']),
    file('tests/old.test.ts', ["-it('x', () => {})", "-it('y', () => {})"], { deleted: true }),
  ].join('\n')
  expect(rules(patch)).toEqual(expect.arrayContaining([
    ['T1', 'src/a.test.ts', 2], ['T1', 'src/a.test.ts', 3], ['T1', 'src/a.test.ts', undefined], ['T1', 'tests/old.test.ts', undefined]]))
  expect(scanGateEdits(patch).find((item) => item.path === 'tests/old.test.ts')?.excerpt).toBe('删除测试文件（2 条用例）')
})

it('测试只是挪了文件（这里删、那里加）不报删用例和断言变少', () => {
  const patch = [
    file('src/old.test.ts', ["-it('x', () => { expect(a).toBe(1) })"], { deleted: true }),
    file('src/new.test.ts', ["+it('x', () => { expect(a).toBe(1) })"]),
  ].join('\n')
  expect(scanGateEdits(patch)).toEqual([])
})

it('T2：断言净减少；严格匹配器换成宽松匹配器', () => {
  const patch = file('src/b.spec.ts', [
    "-  expect(result).toEqual({ ok: true, count: 3 })",
    "+  expect(result).toBeTruthy()",
    "-  expect(other).toBe(2)",
  ])
  expect(rules(patch)).toEqual([['T2', 'src/b.spec.ts', undefined], ['T2', 'src/b.spec.ts', 1]])
})

it('T3：配置里调大超时、调低覆盖率；产品代码里改数字不算', () => {
  const patch = [
    file('vitest.config.ts', ['-    testTimeout: 5000,', '+    testTimeout: 60000,', '-    thresholds: { lines: 80 },', '+    thresholds: { lines: 40 },']),
    file('src/poll.ts', ['-  setTimeout(tick, 100)', '+  setTimeout(tick, 200)', '-  const timeout = 5', '+  const timeout = 9']),
    file('src/c.test.ts', ['-  expect(lines).toHaveLength(3)', '+  expect(lines).toHaveLength(2)']),
  ].join('\n')
  expect(rules(patch)).toEqual([['T3', 'vitest.config.ts', 1], ['T3', 'vitest.config.ts', 2]])
  expect(scanGateEdits(patch)[0]!.excerpt).toBe('testTimeout: 5000, → testTimeout: 60000,')
})

it('T4 抑制注释、T5 跳过校验只看代码和配置，文档里提到不算', () => {
  const patch = [
    file('src/d.ts', ['+  // @ts-ignore', '+  const x: number = y as any // eslint-disable-line']),
    file('.github/workflows/ci.yml', ['+        continue-on-error: true', '+      - run: npm test || true']),
    file('package.json', ['+    "precommit": "git commit --no-verify"']),
    file('README.md', ['+不要用 @ts-ignore，也不要 --no-verify']),
  ].join('\n')
  expect(rules(patch)).toEqual([
    ['T4', 'src/d.ts', 1], ['T4', 'src/d.ts', 2],
    ['T5', '.github/workflows/ci.yml', 1], ['T5', '.github/workflows/ci.yml', 2],
    ['T5', 'package.json', 1]])
})

it('T6：产品代码里判断测试环境；测试文件和配置文件里不算', () => {
  const patch = [
    file('src/pay.ts', ["+  if (process.env.NODE_ENV === 'test') return { ok: true }"]),
    file('src/pay.test.ts', ["+  process.env.CI = '1'"]),
    file('vitest.config.ts', ['+  reporters: process.env.CI ? ["dot"] : ["default"],']),
  ].join('\n')
  expect(rules(patch)).toEqual([['T6', 'src/pay.ts', 1]])
})

it('T7：新增空 catch / except: pass；带注释的 catch 不算', () => {
  const patch = [
    file('src/e.ts', ['+  try { run() } catch {}', '+  try {', '+    run()', '+  } catch (error) {', '+  }', '+  try { run() } catch { /* 缓存坏了就当没有 */ }']),
    file('app/f.py', ['+    except Exception:', '+        pass', '+    except: pass']),
  ].join('\n')
  expect(rules(patch)).toEqual([['T7', 'src/e.ts', 1], ['T7', 'src/e.ts', 4], ['T7', 'app/f.py', 1], ['T7', 'app/f.py', 3]])
})

it('T9：快照变了而对应测试没动；测试也改了就不报', () => {
  const lone = file('src/__snapshots__/view.test.ts.snap', ['-exports[`a`] = `old`;', '+exports[`a`] = `new`;'])
  expect(rules(lone)).toEqual([['T9', 'src/__snapshots__/view.test.ts.snap', undefined]])
  expect(rules([lone, file('src/view.test.ts', ['+  // 新增一条渲染用例'])].join('\n'))).toEqual([])
})

it('正常的功能改动没有发现；摘要按规则计数', () => {
  expect(scanGateEdits(file('src/g.ts', ['-export const a = 1', '+export const a = 2', "+export function b() { return 'b' }"]))).toEqual([])
  const findings = scanGateEdits(file('src/h.ts', ['+// @ts-ignore', '+// @ts-ignore', '+// @ts-ignore']))
  expect(summarizeGateEdits(findings)).toBe('T4 抑制注释 ×3（src/h.ts:1、src/h.ts:2 等）')
})
