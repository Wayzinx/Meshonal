import { House, Inbox, Laptop, ListTodo, Settings, Workflow, type LucideIcon } from 'lucide-react'
import { personalSteward } from './space'

/**
 * 空间侧栏的导航项（components/layout 渲染）。⌘K 的“页面”分组必须一一覆盖（command-palette/pages.test.ts）。
 * 只放六项（docs/design/29）：看板在需求页里，评测、自动化在流水线页里，知识库从设置进，旧地址由 lib/router 换过来。
 */
export interface NavItem {
  to: string
  label: string
  icon: LucideIcon
  /** 悬停时图标的小动作（layout.css 的 data-motion）。 */
  motion: string
  /** 当前路径（去掉空间前缀）是否属于这一项。 */
  active: (path: string) => boolean
}

/** path 是 base 本身或它下面的页面（/settingss 这种打错的地址不算）。 */
const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`)

export const SPACE_NAV: NavItem[] = [
  { to: '/', label: '首页', icon: House, motion: 'tiles', active: (p) => p === '/' },
  { to: '/requirements', label: '需求', icon: ListTodo, motion: 'check', active: (p) => under(p, '/requirements') || under(p, '/req') || under(p, '/run') },
  { to: '/attention', label: '待办', icon: Inbox, motion: 'inbox', active: (p) => p === '/attention' },
  { to: '/workflows', label: '流水线', icon: Workflow, motion: 'flow', active: (p) => under(p, '/workflows') || p === '/eval' },
  { to: '/devices', label: '设备', icon: Laptop, motion: 'tilt', active: (p) => p === '/devices' },
  { to: '/settings', label: '设置', icon: Settings, motion: 'turn', active: (p) => under(p, '/settings') || under(p, '/knowledge') },
]

/**
 * 侧栏的两种模式：个人（管家，跨空间）、空间（当前空间的首页与各业务页）。
 * path 是去掉空间前缀的路径；pathname 是完整地址，用来区分不带前缀的旧 /solo（个人）和空间里的旧 /solo（现在的首页）。
 */
export type RailMode = 'personal' | 'space'

export function railMode(path: string, pathname: string): RailMode {
  if (path === '/personal' || (path === '/solo' && personalSteward(pathname))) return 'personal'
  return 'space'
}
