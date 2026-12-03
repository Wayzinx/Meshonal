import type { EvalSuiteCase } from '@meshonal/core'
import { artifactPath, HttpError } from './http.js'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

export function validateWebSuiteCases(cases: unknown[]): EvalSuiteCase[] {
  for (const value of cases) {
    if (!record(value) || !record(value.input) || !record(value.grader)) throw new HttpError(400, '用例必须包含 input 和 grader 对象')
    const checks = value.grader.deterministic ?? []
    if (!Array.isArray(checks) || checks.some(check => !record(check))) throw new HttpError(400, 'deterministic 必须是检查对象数组')
    if (checks.some(check => check.kind === 'command')) throw new HttpError(400, 'Web 评测不允许运行数据集自带命令；请由维护者在隔离的 CLI 环境中执行')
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
