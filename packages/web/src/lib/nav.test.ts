import { expect, it } from 'vitest'
import { railMode, SPACE_NAV } from './nav'

it('侧栏两种模式：个人页是 personal，其余空间页与总控均属于 space', () => {
  expect(railMode('/personal', '/personal')).toBe('personal')
  // 不带空间前缀的旧 /solo 是个人页；空间里的 /solo 与 /steward 是空间总控
  expect(railMode('/solo', '/solo')).toBe('personal')
  expect(railMode('/solo', '/s/shop/solo')).toBe('space')
  expect(railMode('/steward', '/steward')).toBe('space')
  for (const path of ['/', '/requirements', '/spaces', '/devices']) expect(railMode(path, path)).toBe('space')
})

it('空间导航首位是 空间总管，紧接总览，且每个图标悬停动画互不重复', () => {
  expect(SPACE_NAV[0]?.label).toBe('空间总管')
  expect(SPACE_NAV[0]?.to).toBe('/steward')
  expect(SPACE_NAV[1]?.label).toBe('总览')
  const motions = SPACE_NAV.map((n) => n.motion)
  expect(new Set(motions).size).toBe(motions.length)
})
