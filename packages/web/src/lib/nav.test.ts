import { expect, it } from 'vitest'
import { railMode, SPACE_NAV } from './nav'

it('侧栏两种模式：个人页是 personal，其余空间页均属于 space', () => {
  expect(railMode('/personal', '/personal')).toBe('personal')
  // 不带空间前缀的旧 /solo 是个人页；空间里的 /solo 是首页
  expect(railMode('/solo', '/solo')).toBe('personal')
  expect(railMode('/solo', '/s/shop/solo')).toBe('space')
  for (const path of ['/', '/requirements', '/spaces', '/devices']) expect(railMode(path, path)).toBe('space')
})

it('空间导航只有六项，每个图标悬停动画互不重复', () => {
  expect(SPACE_NAV.map((n) => n.label)).toEqual(['首页', '需求', '待办', '流水线', '设备', '设置'])
  const motions = SPACE_NAV.map((n) => n.motion)
  expect(new Set(motions).size).toBe(motions.length)
})
