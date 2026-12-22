import { useEffect, useId, useReducer, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, ChevronDown, CircleCheck, RotateCcw } from 'lucide-react'
import { materials, newPractice, practiceEvidence, practiceReducer, type PracticeState } from './delivery-practice-state.js'
import './delivery-practice.css'

const headings = {
  pick: '从个人会话里挑选材料',
  share: '核对团队能看到什么',
  gate: '核对证据，决定是否准出',
  repair: '已打回，开发已修复重复提醒',
  done: '练习完成，修复版已准出',
}

function PracticeBranch() {
  return (
    <svg aria-hidden viewBox="0 0 40 40" fill="none" preserveAspectRatio="none">
      <path d="M0 20H9C23 20 17 7 31 7H40M9 20C23 20 17 33 31 33H40" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function PracticeRun({ state }: { state: PracticeState }) {
  const checks = practiceEvidence(state)
  return (
    <>
      <div className="practice-flow" role="img" aria-label={`第 ${state.version} 版开发完成，提醒时间和重试去重并行检查结束，等待审批`}>
        <span>第 {state.version} 版<br />开发完成</span>
        <PracticeBranch />
        <div>{checks.map((check) => <span key={check.name}>{check.name}</span>)}</div>
        <PracticeBranch />
        <strong>等待审批</strong>
      </div>
      <ul className="practice-list" aria-label="验收证据">
        {checks.map((check) => (
          <li key={check.name}>
            <strong>{check.name}</strong>
            <span className="practice-verdict" data-status={check.status}>{check.status}</span>
            <div>{check.detail}</div>
          </li>
        ))}
      </ul>
    </>
  )
}

export function DeliveryPractice({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(practiceReducer, newPractice)
  const [expanded, setExpanded] = useState(false)
  const { step, selected, notice } = state
  const linksId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const previous = useRef(step)
  useEffect(() => {
    if (previous.current !== step) heading.current?.focus()
    previous.current = step
  }, [step])
  const progress = { pick: 1, share: 2, gate: 3, repair: 3, done: 4 }[step]
  const linksOpen = expanded || step === 'done'
  return (
    <section className="delivery-practice" aria-label="优惠券提醒交付练习">
      <h3 ref={heading} tabIndex={-1}><span>{progress} / 4</span>{headings[step]}</h3>
      {step === 'pick' && (
        <>
          <div className="practice-pick">
            {materials.map(({ id, label, text }) => (
              <label key={id}>
                <input type="checkbox" checked={selected[id]} onChange={() => dispatch(id)} />
                <span><strong>{label}</strong>{text}</span>
              </label>
            ))}
          </div>
          {!selected.brief && <p role="status">请带上需求与验收标准，团队才能知道要交付什么。</p>}
        </>
      )}
      {step === 'share' && (
        <>
          <p>模拟提交到「优惠券项目」。空间全体成员都能看到下列材料。</p>
          <ul className="practice-list" aria-label="将分享给团队的材料">
            {materials.filter(({ id }) => selected[id]).map(({ id, label, text }) => (
              <li key={id}><strong>{label}</strong><div>{text}</div></li>
            ))}
          </ul>
          <p className={selected.private ? 'practice-warning' : undefined}>
            {selected.private ? '原文含有手机号，请返回取消勾选「个人对话原文」。' : '其余对话留在个人会话里，团队看不到。'}
          </p>
        </>
      )}
      {step === 'gate' && <PracticeRun state={state} />}
      {step === 'repair' && (
        <p>第 1 版重试时又发了一条提醒。第 2 版会先核对券号，已提醒过的券直接跳过。用同一份样本重跑两项检查，再看是否达标。</p>
      )}
      {step === 'done' && (
        <p className="practice-receipt">
          <CircleCheck aria-hidden />
          <span>第 2 版提前 24 小时提醒，重试后仍只发了 1 条。两项验收均通过。练习没有发布任何内容。</span>
        </p>
      )}
      {notice && <p className="practice-warning" role="status">{notice}</p>}
      <div className="practice-actions">
        {step === 'pick' && (
          <button type="button" className="btn btn-primary" disabled={!selected.brief} onClick={() => dispatch('review')}>预览分享范围 <ArrowRight aria-hidden /></button>
        )}
        {step === 'share' && (
          <>
            <button type="button" className="btn" onClick={() => dispatch('edit')}>返回选材</button>
            <button type="button" className="btn btn-primary" disabled={selected.private} onClick={() => dispatch('run')}>确认并运行练习流水线</button>
          </>
        )}
        {step === 'gate' && (
          <>
            <button type="button" className="btn" onClick={() => dispatch('reject')}>打回</button>
            <button type="button" className="btn" onClick={() => dispatch('approve')}>批准准出</button>
          </>
        )}
        {step === 'repair' && <button type="button" className="btn btn-primary" onClick={() => dispatch('rerun')}>重跑修复版</button>}
        {step === 'done' && <button type="button" className="btn" onClick={() => dispatch('restart')}><RotateCcw aria-hidden />再练一次</button>}
      </div>
      <div className="practice-next">
        {step === 'done' ? (
          <strong>下一步，查看示例或在自己的环境中试试</strong>
        ) : (
          <button type="button" aria-expanded={expanded} aria-controls={linksId} onClick={() => setExpanded(!expanded)}>
            查看只读示例和实际入口 <ChevronDown aria-hidden />
          </button>
        )}
        <div hidden={!linksOpen} id={linksId}>{children}</div>
      </div>
    </section>
  )
}
