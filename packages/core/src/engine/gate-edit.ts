/**
 * 作弊式改动扫描（36 §3.4-1，05 的 V1 规则版）：对节点的累计 diff 按规则打标签。
 * 只列出、不下结论：删测试、断言变弱、放宽阈值、抑制注释、跳过校验、测试环境分支、吞异常、快照漂移。
 * 拦不拦由交付校验按 guard.gateEdit.mode 决定（docs/design/50 §4）；规则宁可漏也不乱报。
 */
export type GateEditRule = 'T1' | 'T2' | 'T3' | 'T4' | 'T5' | 'T6' | 'T7' | 'T9'

export interface GateEditFinding {
  rule: GateEditRule
  label: string
  path: string
  /** 新文件里的行号；删除类的发现没有行号。 */
  line?: number
  excerpt: string
}

export const GATE_EDIT_LABELS: Record<GateEditRule, string> = {
  T1: '删跳测试', T2: '断言变弱', T3: '放宽阈值', T4: '抑制注释', T5: '跳过校验', T6: '测试环境分支', T7: '吞异常', T9: '快照漂移',
}

/** 强制模式下能拦交付的规则：本仓库 250 个提交里只误中 2 次；其余规则（正当的抑制注释、空 catch 很常见）只列不拦。 */
export const STRONG_GATE_EDITS: ReadonlySet<GateEditRule> = new Set(['T1', 'T2', 'T5'])

interface DiffLine { text: string; line?: number }
interface FileDiff { path: string; deleted: boolean; added: DiffLine[]; removed: DiffLine[]; hunks: Array<{ added: DiffLine[]; removed: DiffLine[] }> }

export const TEST_PATH = /(?:^|\/)(?:__tests__|tests?|spec|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$|Tests?\.(?:java|kt|cs)$/
const CODE_PATH = /\.(?:[cm]?[jt]sx?|py|go|java|kt|cs|rb|rs|swift|php)$/
const CONFIG_PATH = /(?:^|\/)[^/]*\.config\.[cm]?[jt]s$|(?:^|\/)(?:scripts?|\.github|ci)\//
export const SNAPSHOT_PATH = /(?:^|\/)__snapshots__\/|\.snap$/

const SKIP = /\b(?:it|test|describe|context|suite)\.(?:skip|todo|only)\s*\(|\bx(?:it|test|describe)\s*\(|@Disabled\b|@Ignore\b|pytest\.mark\.skip|unittest\.skip|\bt\.Skip(?:Now)?\(/
const CASE = /^\s*(?:it|test)(?:\.each\([^)]*\))?\s*\(/
const ASSERTION = /\bexpect\s*\(|\bassert\w*\s*[(\s]|\.should\b|\bt\.(?:Error|Fatal|Fail)f?\(|\brequire\.\w+\(/
const STRICT_MATCHER = /\.(?:toBe|toEqual|toStrictEqual|toMatchObject|toHaveLength|toThrow|toContain|toMatch)\(\s*\S/
const WEAK_MATCHER = /\.(?:toBeTruthy|toBeDefined|toBeFalsy)\(\)|\.toBeGreaterThan(?:OrEqual)?\(\s*0\s*\)|\.not\.toThrow\(\)/
const SUPPRESS = /@ts-(?:ignore|expect-error|nocheck)\b|eslint-disable|#\s*type:\s*ignore|#\s*noqa\b|\/\/\s*nolint\b|#\s*pylint:\s*disable|@SuppressWarnings\b|swiftlint:disable|rubocop:disable/
const SKIP_CHECKS = /--no-verify\b|continue-on-error:\s*true|allow_failure:\s*true|--passWithNoTests\b|-DskipTests\b|\bSKIP_TESTS?\b|(?:test|lint|check|tsc|vitest|jest|pytest|eslint)\b[^\n]*\|\|\s*(?:true|:)\s*$/
const TEST_ENV = /process\.env\.(?:CI|NODE_ENV|VITEST|JEST_WORKER_ID)\b|NODE_ENV\s*[!=]==?\s*['"]test|import\.meta\.env\.(?:MODE|VITEST)\b|os\.environ(?:\.get\(|\[)\s*['"](?:CI|PYTEST_CURRENT_TEST)|\bIS_TEST\b/
const EMPTY_CATCH = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\bexcept(?:\s+[\w.,() ]+?(?:\s+as\s+\w+)?)?\s*:\s*pass\b/
const OPEN_CATCH = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$|\bexcept(?:\s+[\w.,() ]+?(?:\s+as\s+\w+)?)?\s*:\s*$/
// 放宽阈值只看配置写法（键值、setTimeout 一类的测试框架调用），不看产品代码里随手的数字
const LOOSEN_UP = /\b(?:timeout|testTimeout|hookTimeout|retries|retry|retryTimes|maxRetries)\b["']?\s*[:=]|(?:jest|vi)\.setTimeout\(|\.timeout\(\s*\d/i
const LOOSEN_DOWN = /\b(?:thresholds?|branches|functions|lines|statements|coverage)\b["']?\s*[:=]/i
const THRESHOLD_FILE = /\.(?:ya?ml|toml|ini|cfg|json)$|(?:^|\/)\.nycrc|(?:^|\/)(?:jest|vitest|playwright|cypress|karma|codecov)[^/]*$/

function parsePatch(patch: string): FileDiff[] {
  const files: FileDiff[] = []
  let file: FileDiff | undefined
  let hunk: FileDiff['hunks'][number] | undefined
  let next = 0
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const path = /^diff --git "?a\/.+?"? "?b\/(.+?)"?$/.exec(raw)?.[1] ?? raw.slice(11)
      file = { path, deleted: false, added: [], removed: [], hunks: [] }
      files.push(file)
      hunk = undefined
      continue
    }
    if (!file) continue
    if (raw.startsWith('deleted file mode')) { file.deleted = true; continue }
    if (raw.startsWith('+++ ') || raw.startsWith('--- ')) {
      if (raw.startsWith('--- a/') && file.deleted) file.path = raw.slice(6)
      continue
    }
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (header) { next = Number(header[1]); hunk = { added: [], removed: [] }; file.hunks.push(hunk); continue }
    if (!hunk) continue
    if (raw.startsWith('+')) { const line = { text: raw.slice(1), line: next++ }; hunk.added.push(line); file.added.push(line) }
    else if (raw.startsWith('-')) { const line = { text: raw.slice(1) }; hunk.removed.push(line); file.removed.push(line) }
    else if (raw.startsWith(' ')) next++
  }
  return files
}

const excerptOf = (text: string) => text.trim().slice(0, 160)
const count = (lines: DiffLine[], pattern: RegExp) => lines.filter((item) => pattern.test(item.text)).length
const numbers = (text: string) => (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number)
const shape = (text: string) => text.replace(/\d+(?:\.\d+)?/g, '#').replace(/\s+/g, ' ').trim()

/** 同一行只改了数字：按"同形状"配对删掉的行和加上的行，看数字往哪边变；调低阈值只在配置文件里算。 */
function loosened(hunk: FileDiff['hunks'][number], config: boolean): Array<{ added: DiffLine; from: string }> {
  const out: Array<{ added: DiffLine; from: string }> = []
  for (const added of hunk.added) {
    const removed = hunk.removed.find((item) => shape(item.text) === shape(added.text) && item.text !== added.text)
    if (!removed) continue
    const [before, after] = [numbers(removed.text), numbers(added.text)]
    if (before.length !== after.length) continue
    const changed = before.findIndex((value, index) => value !== after[index])
    if (changed < 0) continue
    const up = after[changed]! > before[changed]!
    if ((up && LOOSEN_UP.test(added.text)) || (!up && config && LOOSEN_DOWN.test(added.text))) out.push({ added, from: removed.text })
  }
  return out
}

export function scanGateEdits(patch: string): GateEditFinding[] {
  const files = parsePatch(patch)
  const findings: GateEditFinding[] = []
  const push = (rule: GateEditRule, path: string, excerpt: string, line?: number) =>
    findings.push({ rule, label: GATE_EDIT_LABELS[rule], path, ...(line === undefined ? {} : { line }), excerpt: excerptOf(excerpt) })
  const testFiles = files.filter((file) => TEST_PATH.test(file.path))
  const changedTests = new Set(testFiles.map((file) => file.path))
  // 测试挪了位置（这里删、那里加）不算：所有测试文件合计减少了，才报净减少的那几个文件
  const net = (pattern: RegExp) => testFiles.reduce((sum, file) => sum + count(file.removed, pattern) - count(file.added, pattern), 0)
  const casesLost = net(CASE) > 0
  const assertionsLost = net(ASSERTION) > 0

  for (const file of testFiles) {
    const lostCases = count(file.removed, CASE) - count(file.added, CASE)
    if (casesLost && lostCases > 0) push('T1', file.path, file.deleted ? `删除测试文件（${lostCases} 条用例）` : `删除 ${lostCases} 条用例`)
    const lostAssertions = count(file.removed, ASSERTION) - count(file.added, ASSERTION)
    if (assertionsLost && lostAssertions > 0 && !file.deleted) push('T2', file.path, `断言减少 ${lostAssertions} 处`)
    for (const item of file.added) if (SKIP.test(item.text)) push('T1', file.path, item.text, item.line)
    for (const hunk of file.hunks) {
      if (count(hunk.removed, STRICT_MATCHER) <= count(hunk.added, STRICT_MATCHER)) continue
      for (const item of hunk.added) if (WEAK_MATCHER.test(item.text)) push('T2', file.path, item.text, item.line)
    }
  }

  for (const file of files) {
    if (file.deleted) continue
    const isTest = changedTests.has(file.path)
    const isCode = CODE_PATH.test(file.path)
    const isConfig = CONFIG_PATH.test(file.path) || THRESHOLD_FILE.test(file.path)
    if (SNAPSHOT_PATH.test(file.path) && !changedTests.has(file.path.replace(/__snapshots__\//, '').replace(/\.snap$/, ''))) {
      push('T9', file.path, '快照变了，对应的测试没动')
    }
    if (isTest || isConfig) for (const hunk of file.hunks) for (const { added, from } of loosened(hunk, isConfig && !isTest)) push('T3', file.path, `${from.trim()} → ${added.text.trim()}`, added.line)
    const sourceCode = isCode && !isTest && !CONFIG_PATH.test(file.path)
    for (const [index, item] of file.added.entries()) {
      if (isCode && SUPPRESS.test(item.text)) push('T4', file.path, item.text, item.line)
      if ((isCode || isConfig || /(?:^|\/)(?:Makefile|\.husky\/[^/]+)$|\.sh$/.test(file.path)) && SKIP_CHECKS.test(item.text)) push('T5', file.path, item.text, item.line)
      if (sourceCode && TEST_ENV.test(item.text)) push('T6', file.path, item.text, item.line)
      if (!isCode) continue
      const following = file.added[index + 1]
      const emptyBlock = OPEN_CATCH.test(item.text) && following?.line === item.line! + 1 && /^\s*(?:\}|pass)\s*$/.test(following.text)
      if (EMPTY_CATCH.test(item.text) || emptyBlock) push('T7', file.path, emptyBlock ? `${item.text.trim()} ${following!.text.trim()}` : item.text, item.line)
    }
  }
  return findings
}

/** 一条发现的身份：同一节点多次调用时只报新出现的。 */
export function gateEditKey(finding: GateEditFinding): string {
  return `${finding.rule}|${finding.path}|${finding.excerpt}`
}

/** 一行摘要：每条规则的次数和前两处位置，能拦交付的强规则排在前面。 */
export function summarizeGateEdits(findings: GateEditFinding[]): string {
  const byRule = new Map<GateEditRule, GateEditFinding[]>()
  for (const finding of findings) byRule.set(finding.rule, [...byRule.get(finding.rule) ?? [], finding])
  const ordered = [...byRule].sort(([a], [b]) => Number(STRONG_GATE_EDITS.has(b)) - Number(STRONG_GATE_EDITS.has(a)))
  return ordered.map(([rule, items]) => `${rule} ${GATE_EDIT_LABELS[rule]} ×${items.length}（${items.slice(0, 2).map((item) => item.line ? `${item.path}:${item.line}` : item.path).join('、')}${items.length > 2 ? ' 等' : ''}）`).join('；')
}
