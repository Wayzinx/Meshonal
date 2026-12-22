import type { RunState, TaskSpec } from '@meshonal/core'
import { isWorking } from './task-metrics'

export function dispatchSpec(run: RunState) {
  const spec = run.args.__leadTask as TaskSpec | undefined
  if (run.workflowId.startsWith('task:') && spec && typeof spec.instructions === 'string' && spec.title && spec.role) return spec
}

export function rerunDisabled(run: RunState) {
  if (isWorking(run.status)) return '本次还未结束，先在运行详情中继续或处理待办。'
  if (run.workflowId === 'lead' || (run.kind === 'task' || run.workflowId.startsWith('task:')) && !dispatchSpec(run)) {
    return '这次对话没有独立的派发参数。请从下方的节点回放并修改输入。'
  }
}

export function editableArgs(run: RunState) {
  return Object.fromEntries(Object.entries(run.args).filter(([key]) => !key.startsWith('__') && !['workflowRev', 'tier'].includes(key)))
}

export function rerunCommand(run: RunState, content: string) {
  const disabled = rerunDisabled(run)
  if (disabled) throw new Error(disabled)
  const task = dispatchSpec(run)
  const reason = '从评测页重新运行，对照 ' + run.runId
  const { requirementId, workflowId } = run
  if (!content.trim() || content.includes('[REDACTED')) throw new Error('请确认已填写完整内容，移除脱敏占位符。')
  if (task) return { command: 'task.dispatch', body: { reason, input: { requirementId, task: { ...task, instructions: content } } } }
  let args: unknown
  try { args = JSON.parse(content) } catch { throw new Error('参数不是有效的 JSON，请检查引号和逗号。') }
  if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('运行参数应为 JSON 对象。')
  if (Object.keys(args).some(key => key.startsWith('__') || ['workflowRev', 'tier', 'prototype', 'constructor'].includes(key))) {
    throw new Error('不能覆盖系统运行参数。')
  }
  return { command: 'run.start', body: { reason, input: { requirementId, workflowId, args, ...(run.budget ? { budget: run.budget } : {}) } } }
}
