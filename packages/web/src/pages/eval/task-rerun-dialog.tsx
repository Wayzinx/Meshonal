import { useState } from 'react'
import type { RunDetail } from '@meshonal/core'
import { invalidate, useSource } from '../../api'
import { Dialog, toast } from '../../components/ui'
import { Link } from '../../lib/router'
import { dispatchSpec, editableArgs, rerunCommand } from './task-rerun'

export function RerunDialog({ detail, close, onStarted }: {detail: RunDetail; close: () => void; onStarted: (id: string) => void}) {
  const ds = useSource()
  const { run, workflow } = detail
  const task = dispatchSpec(run)
  const [content, change] = useState(() => task?.instructions ?? JSON.stringify(editableArgs(run), null, 2))
  const [busy, loading] = useState(false)
  const [message, setError] = useState('')
  async function start() {
    if (busy) return
    loading(true)
    setError('')
    try {
      const { command, body } = rerunCommand(run, content)
      const result = await ds.runCommand(command, body)
      if (!result.ok) throw new Error(result.message)
      const value = result.result as { runId?: string; refs?: { runId?: string; taskRunId?: string } } | undefined
      const id = value?.runId ?? value?.refs?.runId ?? value?.refs?.taskRunId
      invalidate()
      close()
      if (id) onStarted(id)
      else toast('已提交，请刷新任务列表查找新运行', { tone: 'success' })
    } catch (error) { setError((error as Error).message) }
    finally { loading(false) }
  }
  return <Dialog open dismissible={!busy} onClose={close} title="重跑整个任务" description={run.requirementId + ' · ' + workflow.title}
    footer={<><button className="btn" disabled={busy} onClick={close}>取消</button>
      <button className="btn btn-primary" disabled={busy} onClick={() => void start()}>{busy ? '正在启动' : '确认启动新运行'}</button></>}>
    <div className="lab-stack em-form">
      <p>会在原需求中启动一次正式运行，可能调用外部工具、写入文件并消耗模型额度。完成后自动与本次比较。</p>
      <p>使用当前空间的配置。回放里的临时编辑不会自动写入任务。{!task && <>可先<Link className="link" to={'/workflows/' + encodeURIComponent(workflow.id)}>修改工作流</Link>，再回来重跑。</>}</p>
      <label>{task ? '任务指令' : '工作流参数（JSON）'}
        <textarea className="textarea" rows={7} value={content} onChange={e => change(e.target.value)} />
      </label>
      {task && <p>执行角色 {task.role} · 沿用原任务的输入、产物、写入范围和评审配置。</p>}
      {message && <p role="alert" className="lab-fail">{message}</p>}
    </div>
  </Dialog>
}
