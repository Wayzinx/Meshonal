import { afterEach, describe, expect, it, vi } from 'vitest'

async function setup(path = '/s/shop/settings?tab=agents') {
  vi.resetModules()
  const urls = [new URL(path, 'http://app.test')]
  const states: Record<string, unknown>[] = []
  let cursor = 0
  const location = urls[0]!
  const handlers: Record<string, () => void> = {}
  const history = {
    state: {} as Record<string, unknown>,
    replaceState(state: Record<string, unknown>, _: string, to: string) { location.href = new URL(to, location.origin).href; urls[cursor] = new URL(location.href); states[cursor] = state; this.state = state },
    pushState(state: Record<string, unknown>, _: string, to: string) { cursor++; urls.splice(cursor); states.splice(cursor); this.replaceState(state, _, to) },
    go(delta: number) { cursor += delta; location.href = urls[cursor]!.href; this.state = states[cursor]!; handlers.popstate?.() },
  }
  vi.stubGlobal('location', location)
  vi.stubGlobal('history', history)
  vi.stubGlobal('document', { querySelector: () => null, hidden: true })
  vi.stubGlobal('window', { addEventListener: (name: string, fn: () => void) => { handlers[name] = fn }, scrollTo() {} })
  const router = await import('./router')
  const guard = await import('./navigation-guard')
  return { router, guard, location, history }
}
afterEach(() => vi.unstubAllGlobals())

describe('保留旧地址规范化的草稿导航保护', () => {
  it('拒绝切主 Tab 或侧栏时地址不动，注销后可离开', async () => {
    const { router, guard, location } = await setup()
    const off = guard.registerNavigationGuard(() => false)
    router.setQuery({ tab: 'runtime' })
    router.navigate('/requirements')
    expect(location.pathname + location.search).toBe('/s/shop/settings?tab=agents')
    off()
    router.setQuery({ tab: 'runtime' })
    expect(location.search).toBe('?tab=runtime')
  })
  it('浏览器后退取消后恢复原历史项，不卸载草稿；同意后可后退', async () => {
    const { router, guard, location, history } = await setup()
    router.navigate('/requirements')
    const off = guard.registerNavigationGuard(() => false)
    history.go(-1)
    expect(location.pathname).toBe('/s/shop/requirements')
    off()
    history.go(-1)
    expect(location.pathname).toBe('/s/shop/settings')
  })
  it('允许时不阻断旧路由到 canonical 地址的既有改动', async () => {
    const { router, guard, location } = await setup()
    const fn = vi.fn(() => true)
    const off = guard.registerNavigationGuard(fn)
    router.navigate('/settings/repos')
    expect(location.pathname + location.search).toBe('/s/shop/settings?tab=repos')
    expect(fn).toHaveBeenCalledWith('/s/shop/settings?tab=repos')
    off()
  })
})
