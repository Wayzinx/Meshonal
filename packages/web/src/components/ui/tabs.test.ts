import { afterEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

afterEach(() => vi.unstubAllGlobals())
it('设置Tab的选中项关联到有名称的面板，更多不混入tablist', async () => {
  vi.stubGlobal('location', new URL('http://app.test/s/shop/settings'))
  vi.stubGlobal('history', { state: {}, replaceState() {} })
  vi.stubGlobal('window', { addEventListener() {} })
  const { Tabs, TabPanel } = await import('../ui')
  const tabs = renderToStaticMarkup(createElement(Tabs, { tabs: [{ id: 'members', label: '成员' }, { id: 'runtime', label: '模型' }], value: 'members', idPrefix: 'qa-settings', onChange() {} }))
  const panel = renderToStaticMarkup(createElement(TabPanel, { id: 'qa-settings-panel-members', labelledBy: 'qa-settings-tab-members', children: '成员内容' }))
  expect(tabs).toContain('id="qa-settings-tab-members"')
  expect(tabs).toContain('aria-controls="qa-settings-panel-members"')
  expect(panel).toContain('aria-labelledby="qa-settings-tab-members"')
  expect(panel).toContain('role="tabpanel"')
  expect(tabs).toContain('aria-selected="true" tabindex="0"')
  const beforeMore = tabs.slice(0, tabs.indexOf('class="tab tab-more'))
  expect(beforeMore).toContain('</div>')
})
