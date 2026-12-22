import { QualityAlert } from './quality-alert'
import { Samples } from './samples'
import './eval.css'
import './eval-runs.css'

/** 流水线页的「回归用例」页签：样本列表连同它依赖的样式一起按需加载。 */
export function CasesTab() {
  return (
    <div className="wf-cases">
      <QualityAlert what="回归用例的来源" />
      <Samples />
    </div>
  )
}
