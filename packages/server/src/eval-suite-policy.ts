import { graderIssue, type EvalSuiteCase } from '@meshonal/core'
import { artifactPath, HttpError } from './http.js'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

export function validateWebSuiteCases(cases: unknown[], options: { existing?: boolean } = {}): EvalSuiteCase[] {
  for (const value of cases) {
    if (!record(value) || !record(value.input) || !record(value.grader)) throw new HttpError(400, '用例必须包含 input 和 grader 对象')
    const checks = value.grader.deterministic ?? []
    if (!Array.isArray(checks) || checks.some(check => !record(check))) throw new HttpError(400, 'deterministic 必须是检查对象数组')
    const trajectory = value.grader.trajectory ?? []
    if (!Array.isArray(trajectory) || trajectory.some(check => !record(check))) throw new HttpError(400, 'trajectory 必须是检查对象数组')
    if (value.grader.rubric !== undefined && (!record(value.grader.rubric) || !Array.isArray(value.grader.rubric.dimensions))) throw new HttpError(400, 'rubric 必须包含 dimensions 数组')
    if (checks.some(check => check.kind === 'command')) throw new HttpError(400, 'Web 评测不允许运行数据集自带命令；请由维护者在隔离的 CLI 环境中执行')
    if (!options.existing) {
      const fromTrace = record(value.source) && (value.source.kind === 'trace' || Boolean(value.source.traceId))
      const issue = graderIssue(value.grader, fromTrace)
      if (issue) throw new HttpError(400, `用例 ${String(value.id ?? '')} 的评分规则无效，${issue}`)
    }
    if (value.input.outputPath !== undefined) {
      if (typeof value.input.outputPath !== 'string' || !value.input.outputPath.trim() || value.input.outputPath === 'inputs/prd.md') {
        throw new HttpError(400, '请填写工作流实际生成的产物路径，不能用输入需求代替交付物')
      }
      artifactPath(value.input.outputPath)
    }
    if (value.input.fixtureDir !== undefined || value.repoFixtureDir !== undefined) throw new HttpError(400, 'Web 评测不接受宿主夹具目录，请改用内联夹具')
    for (const fixture of [value.input.files, value.input.fixtureFiles, value.frozenFiles]) {
      if (fixture === undefined) continue
      if (!record(fixture)) throw new HttpError(400, '内联夹具必须是路径到文本的映射')
      for (const [path, content] of Object.entries(fixture)) {
        artifactPath(path)
        if (typeof content !== 'string' || /(^|\/)\.(?:git|meshonal)(\/|$)|^meshonal\.config\.json$/i.test(path)) throw new HttpError(400, '内联夹具不能写入项目或仓库元数据')
      }
    }
  }
  return cases as EvalSuiteCase[]
}
