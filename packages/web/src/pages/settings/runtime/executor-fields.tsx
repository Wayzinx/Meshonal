import type { HarnessInfo, HarnessSelector, RuntimeConfig, SettingSource } from '@meshonal/core'
import { SETTING_SOURCE } from '../../../lib/role-executor'
import { ChainFields } from './chain-fields'
import { selectorText } from './shared'
import '../role-form.css'

/** 一个角色用谁：跟随默认，或单独指定（写进角色档案）。角色页和调度页用同一份。 */
export function ExecutorFields({ own, harness, follows, onOwn, onHarness, harnesses, cfg, name }: {
  own: boolean
  harness: HarnessSelector
  /** 跟随默认时会用哪个；几层都没配时为空。 */
  follows?: { harness: HarnessSelector; source: SettingSource }
  onOwn: (own: boolean) => void
  onHarness: (next: HarnessSelector) => void
  harnesses: HarnessInfo[]
  cfg?: RuntimeConfig
  /** 同一页可能有两份表单：单选组的名字要分开。 */
  name: string
}) {
  return (
    <>
      <div className="rf-choice" role="radiogroup" aria-label="用什么跑">
        <label className={`rf-radio${!own ? ' on' : ''}`}>
          <input type="radio" name={name} checked={!own} onChange={() => onOwn(false)} />
          <span>
            <b>跟随默认</b>
            <span className="faint">
              {follows ? <>现在是 <span className="mono">{selectorText(follows.harness)}</span>（{SETTING_SOURCE[follows.source]}）</> : '还没有默认执行器，跟随的话跑到这个角色会报错'}
            </span>
          </span>
        </label>
        <label className={`rf-radio${own ? ' on' : ''}`}>
          <input type="radio" name={name} checked={own} onChange={() => onOwn(true)} />
          <span>
            <b>单独指定</b>
            <span className="faint">写进角色档案，比默认优先</span>
          </span>
        </label>
      </div>
      {own && <ChainFields value={harness} onChange={onHarness} harnesses={harnesses} space={cfg?.scheduling.harness} />}
    </>
  )
}
