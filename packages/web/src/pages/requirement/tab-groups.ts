import { Activity, Bug, ChartNoAxesColumn, ClipboardCheck, FolderOpen, GitBranch, ListChecks, MessagesSquare, Network, type LucideIcon } from 'lucide-react'

export interface TabPart {
  id: string
  label: string
  icon: LucideIcon
}
export interface TabGroup {
  id: string
  label: string
  icon: LucideIcon
  /** 组里不止一块内容时，在页签下面用分段切换。 */
  parts?: TabPart[]
}

/**
 * 需求页四组页签（docs/design/48 §3）。地址里的 ?tab= 仍然写具体内容的 id（reviews、metrics、trace 等），
 * 群聊回执、风险、待办里已经发出去的旧链接都继续有效。
 */
export const TAB_GROUPS: TabGroup[] = [
  { id: 'artifacts', label: '产物', icon: FolderOpen },
  { id: 'chat', label: '对话', icon: MessagesSquare },
  {
    id: 'runs', label: '运行', icon: GitBranch,
    parts: [
      { id: 'runs', label: '运行记录', icon: GitBranch },
      { id: 'metrics', label: '度量', icon: ChartNoAxesColumn },
      { id: 'activity', label: '动态', icon: Activity },
    ],
  },
  {
    id: 'acceptance', label: '验收', icon: ClipboardCheck,
    parts: [
      { id: 'acceptance', label: '验收标准', icon: ListChecks },
      { id: 'reviews', label: '评审', icon: ClipboardCheck },
      { id: 'defects', label: '缺陷', icon: Bug },
      { id: 'trace', label: '追溯', icon: Network },
    ],
  },
]

export const DEFAULT_TAB = 'artifacts'

const has = (group: TabGroup, tab: string) => group.id === tab || Boolean(group.parts?.some((part) => part.id === tab))

/** 地址里的 tab 落在哪一组；不认识的值回到默认页签，不留一片空白。 */
export function resolveTab(raw: string | null): { tab: string; group: TabGroup } {
  const group = raw ? TAB_GROUPS.find((item) => has(item, raw)) : undefined
  return group ? { tab: raw!, group } : { tab: DEFAULT_TAB, group: TAB_GROUPS[0]! }
}
