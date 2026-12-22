import { useState } from 'react'
import { useAsync } from '../../api'
import { navigate } from '../../lib/router'
import { currentSpaceId, lastSpaceId, personalSteward, spacePath } from '../../lib/space'
import { labLink } from '../../pages/eval/lab-model'
import { Dialog, EmptyState, ErrorState, SelectMenu, Skeleton } from '../ui'

export function openReplay(threadId: string, messageId: string, space?: string) {
  const scope = personalSteward(location.pathname) ? 'personal' : 'space'
  const path = labLink({ kind: 'message', scope, threadId, messageId })
  navigate(space ? spacePath(space, path) : path)
}

export function ReplaySpace({ threadId, messageId, onClose }: { threadId: string; messageId: string; onClose: () => void }) {
  const spaces = useAsync(ds => ds.spaces(), [])
  const [selected, select] = useState(currentSpaceId() ?? lastSpaceId())
  const current = spaces.data?.find(s => s.id === selected) ?? spaces.data?.[0]
  return <Dialog open onClose={onClose} title="选择实验空间" description="先查看个人会话快照。确认运行后，才会使用该空间配置的模型。"
    footer={<><button className="btn" onClick={onClose}>取消</button>
      <button className="btn btn-primary" disabled={!current} onClick={() => { onClose(); openReplay(threadId, messageId, current!.id) }}>查看上下文</button></>}>
    {spaces.error ? <ErrorState compact error={spaces.error} onRetry={spaces.reload} /> : !spaces.data ? <Skeleton /> :
      spaces.data.length ? <SelectMenu ariaLabel="实验空间" fullWidth value={current?.id} onChange={select}
        options={spaces.data.map(s => ({ value: s.id, label: s.name, description: s.id }))} /> : <EmptyState compact title="当前账号还没有可访问的实验空间" body="请先加入空间，再回来选择。" />}
  </Dialog>
}
