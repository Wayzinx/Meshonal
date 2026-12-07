/**
 * 总管（空间共享）和管家（个人）按地址区分（docs/design/46 §2），和 api/client 选接口的规则一致。
 * vitest 跑在 node 环境：router 模块加载时就读 location / history / window，先放一个假地址栏再动态导入。
 */
import { afterEach, expect, it, vi } from 'vitest'

async function load() {
  vi.stubGlobal('location', new URL('http://app.test/s/shop/solo'))
  vi.stubGlobal('history', { state: null, replaceState() {}, pushState() {} })
  vi.stubGlobal('window', { addEventListener() {}, scrollTo() {} })
  vi.stubGlobal('document', { querySelector: () => null })
  vi.resetModules()
  return import('./steward-name')
}

afterEach(() => vi.unstubAllGlobals())

it('个人页和全局页是管家，空间里的对话页、停靠面板所在的各页都是总管', async () => {
  const { stewardName } = await load()
  for (const path of ['/personal', '/solo', '/spaces']) expect(stewardName(path)).toBe('管家')
  for (const path of ['/s/shop/solo', '/steward', '/s/shop/req/REQ-1', '/', '/settings']) expect(stewardName(path)).toBe('总管')
})

it('数据里带着旧称呼的按钮文案换成现在问的那个，其他文案不动', async () => {
  const { withStewardName } = await load()
  expect(withStewardName('让管家协助处理', '总管')).toBe('让总管协助处理')
  expect(withStewardName('让总管协助处理', '管家')).toBe('让管家协助处理')
  expect(withStewardName('打开运行', '总管')).toBe('打开运行')
})
