import { expect, it } from 'vitest'
import { railMode } from './nav'

it('侧栏三种模式：个人页是管家，空间里的对话页是总管，其余是空间（docs/design/46 §1）', () => {
  expect(railMode('/personal', '/personal')).toBe('personal')
  // 不带空间前缀的旧 /solo 是个人页；空间里的 /solo 是总管
  expect(railMode('/solo', '/solo')).toBe('personal')
  expect(railMode('/solo', '/s/shop/solo')).toBe('solo')
  expect(railMode('/steward', '/steward')).toBe('solo')
  for (const path of ['/', '/requirements', '/spaces', '/devices']) expect(railMode(path, path)).toBe('space')
})
