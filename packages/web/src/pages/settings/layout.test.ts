import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SettingsCard, SettingsSplit, SettingsStack } from './layout.js'
import { OtherChannels } from './other-channels.js'

describe('settings layout primitives', () => {
  it('SettingsStack 渲染统一纵向栈容器并支持大间距变体', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsStack, { gap: 'lg', children: [createElement('div', { key: 'a' }, 'a'), createElement('div', { key: 'b' }, 'b')] }),
    )
    expect(html).toContain('class="settings-stack is-lg"')
    expect(html).toContain('<div>a</div><div>b</div>')
  })

  it('SettingsCard 统一卡片头部、徽章、操作区和正文容器', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsCard, {
        title: '渠道配置',
        badge: createElement('span', { className: 'chip' }, '已启用'),
        actions: createElement('button', { type: 'button', className: 'btn btn-sm' }, '保存'),
        ariaLabel: '渠道配置',
        children: createElement('p', null, '正文内容'),
      }),
    )
    expect(html).toContain('class="card settings-card"')
    expect(html).toContain('aria-label="渠道配置"')
    expect(html).toContain('class="card-head settings-card-head"')
    expect(html).toContain('class="settings-card-body"')
    expect(html).toContain('已启用')
    expect(html).toContain('保存')
    expect(html).toContain('正文内容')
  })

  it('SettingsSplit 渲染主列和右侧说明栏', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsSplit, {
        aside: createElement('p', null, '说明'),
        children: createElement('div', null, '主列'),
      }),
    )
    expect(html).toContain('class="space-split"')
    expect(html).toContain('<aside class="space-aside"><p>说明</p></aside>')
  })

  it('OtherChannels 使用共享 SettingsCard 与操作区，不再耦合飞书业务样式类', () => {
    const html = renderToStaticMarkup(createElement(OtherChannels))
    expect(html).toContain('GitHub Issue')
    expect(html).toContain('个人微信')
    expect(html).toContain('class="card settings-card"')
    expect(html).toContain('class="settings-card-actions"')
    expect(html).not.toContain('feishu-settings')
    expect(html).not.toContain('feishu-intro')
  })
})
