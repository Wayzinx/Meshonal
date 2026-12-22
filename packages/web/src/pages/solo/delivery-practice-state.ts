export const materials = [
  { id: 'brief', label: '需求与验收标准', text: '优惠券到期前 24 小时提醒，同一张券只提醒一次。' },
  { id: 'sample', label: '重试样本', text: '模拟同一张券的提醒任务执行两次，检查是否重复发送。' },
  { id: 'private', label: '个人对话原文', text: '包含用户手机号和无关聊天，留在个人会话里。' },
] as const

type Material = (typeof materials)[number]['id']
type Action = Material | 'review' | 'edit' | 'run' | 'reject' | 'approve' | 'rerun' | 'restart'

export interface PracticeState {
  step: 'pick' | 'share' | 'gate' | 'repair' | 'done'
  selected: Record<Material, boolean>
  version: 1 | 2
  notice?: string
}

export const newPractice: PracticeState = {
  step: 'pick',
  selected: { brief: true, sample: true, private: false },
  version: 1,
}

// 两次执行使用同一张模拟券。修复版按券去重，未带样本时不能从一次成功推断重试也安全。
export function practiceEvidence({ selected, version }: PracticeState) {
  const attempts = ['C-24', 'C-24']
  const deliveries = version === 1 ? attempts : [...new Set(attempts)]
  const count = selected.sample ? deliveries.length : undefined
  return [
    { name: '提醒时间', detail: '20 日 10:00 到期，19 日 10:00 提醒，提前 24 小时。', status: '通过' },
    {
      name: '重试去重',
      detail: count === undefined ? '未带重试样本，无法验证只发一次。' : `同一张券执行 2 次，应发 1 条，实发 ${count} 条。`,
      status: count === undefined ? '缺证' : count === 1 ? '通过' : '失败',
    },
  ] as const
}

export function practiceReducer(state: PracticeState, action: Action): PracticeState {
  if (action === 'restart') return newPractice
  switch (state.step) {
    case 'pick':
      if (action === 'brief' || action === 'sample' || action === 'private') {
        return { ...state, selected: { ...state.selected, [action]: !state.selected[action] }, notice: undefined }
      }
      if (action === 'review' && state.selected.brief) return { ...state, step: 'share', notice: undefined }
      break
    case 'share':
      if (action === 'edit') return { ...state, step: 'pick' }
      if (action === 'run' && !state.selected.private) return { ...state, step: 'gate' }
      break
    case 'gate': {
      const issue = practiceEvidence(state).find((row) => row.status !== '通过')
      if (action === 'approve') {
        if (issue) return { ...state, notice: `未准出。请打回，${issue.status === '缺证' ? '补齐重试样本后再验证。' : '让开发修复重复提醒后再验证。'}` }
        return { ...state, step: 'done', notice: undefined }
      }
      if (action === 'reject') {
        if (!issue) return { ...state, notice: '两项都已通过。请再核对一次，符合验收标准就可以准出。' }
        if (issue.status === '缺证') return { ...state, step: 'pick', notice: '已打回。请勾选重试样本，重新确认分享范围。' }
        return { ...state, step: 'repair', notice: undefined }
      }
      break
    }
    case 'repair':
      if (action === 'rerun') return { ...state, step: 'gate', version: 2 }
      break
  }
  return state
}
