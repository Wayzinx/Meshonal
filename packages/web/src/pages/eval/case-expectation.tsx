import { useState } from 'react'
import type { EvalSuiteCase, EvalSuiteKind, HybridGraderSpec } from '@meshonal/core'
import { expectedText, needsWorkflowPrd, parseRuleJson, previewTextChecks, ruleCoverage, withExpectedText } from './suite-rules'

function inputObject(json: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(json)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // 高级模式编辑中保留原始草稿，由确认操作提示具体错误。
  }
}

function ruleObject(json: string) {
  try {
    return parseRuleJson(json)
  } catch {
    return undefined
  }
}

function RulePreview({ spec }: { spec: HybridGraderSpec }) {
  const [sample, setSample] = useState('')
  const results = previewTextChecks(spec, sample)
  if (!results.length) return null
  return <details className="st-rule-preview">
    <summary>用一段回答试验文字规则</summary>
    <label>
      <span className="field-label">样例回答</span>
      <textarea className="textarea" rows={2} value={sample} maxLength={50000} onChange={e => setSample(e.target.value)}
        placeholder="粘贴一个正确或错误的回答，检查哪些规则会拦住它" />
    </label>
    <div role="status" className="st-hint">
      {results.map((rule, i) => <div key={i}>
        <strong className={rule.matched === false ? 'sc-warn' : undefined}>
          {rule.matched === undefined ? '待试验' : rule.matched ? '符合' : '不符合'}
        </strong> · {rule.negative ? '不能包含' : '必须包含'}「{rule.value}」
      </div>)}
    </div>
    <p className="st-hint">只在本页检查文字包含规则。样例不会上传，也不计入评测成绩。</p>
  </details>
}

export function CaseExpectation({ suiteKind, source, inputJson, graderJson, onInput, onGrader }: {
  suiteKind: EvalSuiteKind
  source?: EvalSuiteCase['source']
  inputJson: string
  graderJson: string
  onInput: (value: string) => void
  onGrader: (value: string) => void
}) {
  const input = inputObject(inputJson)
  const spec = ruleObject(graderJson)
  const coverage = spec && ruleCoverage(spec, source)
  const setSpec = (next: HybridGraderSpec) => onGrader(JSON.stringify(next, null, 2))
  const key = suiteKind === 'workflow' ? 'prd' : suiteKind === 'steward' ? (input?.text === undefined && input?.prompt !== undefined ? 'prompt' : 'text') : (input?.prompt === undefined && input?.text !== undefined ? 'text' : 'prompt')
  const simpleInput = input && (typeof input[key] === 'string' || input[key] === undefined)
  return (
    <>
      {simpleInput && (
        <label>
          <span className="field-label">{suiteKind === 'workflow' ? '需求说明' : '输入给 Agent 的任务'}</span>
          <textarea className="textarea" rows={3} value={String(input[key] ?? '')}
            placeholder="沿用原始输入，可在高级模式中检查完整参数"
            onChange={(e) => onInput(JSON.stringify({ ...input, [key]: e.target.value }, null, 2))} />
        </label>
      )}
      {suiteKind === 'workflow' && input && (
        <label>
          <span className="field-label">要核对的交付产物路径</span>
          <input className="input mono" placeholder="例如 report/summary.md" value={String(input.outputPath ?? '')}
            onChange={(e) => onInput(JSON.stringify({ ...input, outputPath: e.target.value || undefined }, null, 2))} />
          <span className="st-hint">只读取本次工作流生成的文本产物。留空时，文本检查只能看到运行状态，无法核对正文。</span>
        </label>
      )}
      {input && needsWorkflowPrd(suiteKind, input, source) && (
        <span className="sc-warn st-hint" role="status">这条运行轨迹缺少原始需求，请在「需求说明」中补齐 PRD 后再试跑。</span>
      )}
      {spec && coverage ? (
        <div className="st-expect">
          <label>
            <span className="field-label">期望输出包含</span>
            <input className="input" value={expectedText(spec)} placeholder="例如，单次最多导出 10 万行"
              onChange={(e) => setSpec(withExpectedText(spec, e.target.value))} />
          </label>
          <label>
            <span className="field-label">输出不能包含（可选）</span>
            <input className="input" value={expectedText(spec, true)} placeholder="例如，已批准"
              onChange={(e) => setSpec(withExpectedText(spec, e.target.value, true))} />
          </label>
          <p className="st-hint" role="status">
            {coverage.processOnly ? '当前只检查执行过程，不判断输出内容。填写期望后会同时检查内容。'
              : coverage.pending ? '还缺少输出检查。填写一段必须出现的文字，或在高级模式中配置其他硬性检查。'
                : '输出必须符合已配置的检查。修改上方文字会保留其他检查和轨迹规则。'}
          </p>
          <RulePreview spec={spec} />
          {!coverage.output && (
            <label className="st-check-row">
              <input type="checkbox" checked={coverage.processOnly}
                onChange={(e) => setSpec(e.target.checked
                  ? { ...spec, scope: 'trajectory', trajectory: coverage.trajectory ? spec.trajectory : [...(spec.trajectory ?? []), { kind: 'max_tool_errors', max: 0 }] }
                  : { ...spec, scope: 'output' })} />
              只检查执行过程{coverage.trajectory ? '（沿用轨迹规则）' : '（要求工具零报错）'}
            </label>
          )}
        </div>
      ) : <p role="status" className="sc-warn st-hint">请在高级模式中修正评分规则，再编辑期望输出。</p>}
      <details className="st-advanced">
        <summary>高级模式 · 输入和评分规则 JSON</summary>
        <div className="st-form">
          <label>
            <span className="field-label">输入参数（JSON）</span>
            <textarea className="textarea mono" rows={4} spellCheck={false} value={inputJson} onChange={(e) => onInput(e.target.value)} />
          </label>
          <label>
            <span className="field-label">评分规则（JSON）</span>
            <textarea className="textarea mono" rows={7} spellCheck={false} value={graderJson} onChange={(e) => onGrader(e.target.value)} />
          </label>
          {spec && <div className="st-btn-row">
            <button type="button" className="btn btn-xs" onClick={() => setSpec({ ...spec, scope: 'output', deterministic: [...(spec.deterministic ?? []), { kind: 'field_assert', path: 'status', op: 'equals', value: 'done' }] })}>添加字段检查</button>
            <button type="button" className="btn btn-xs" onClick={() => setSpec({ ...spec, trajectory: [...(spec.trajectory ?? []), { kind: 'no_bottlenecks', kinds: ['hollow_execution', 'guard_violation', 'repeated_failure'] }] })}>添加无空转检查</button>
            <button type="button" className="btn btn-xs" onClick={() => setSpec({ ...spec, trajectory: [...(spec.trajectory ?? []), { kind: 'max_tool_errors', max: 0 }] })}>添加工具零报错检查</button>
          </div>}
        </div>
      </details>
    </>
  )
}
