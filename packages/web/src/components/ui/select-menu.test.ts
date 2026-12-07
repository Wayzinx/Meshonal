import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { SelectMenu } from './select-menu.js'

it('空字符串可以是实际选项，不会显示占位；触发器带字段名及当前值', () => {
  const html = renderToStaticMarkup(createElement(SelectMenu, {
    value: '', options: [{ value: '', label: '本机 Hub' }], onChange: () => {}, ariaLabel: '执行设备', placeholder: '所选设备',
  }))
  expect(html).toContain('aria-label="执行设备：本机 Hub"')
  expect(html).toContain('aria-haspopup="menu" aria-expanded="false"')
  expect(html).not.toContain('所选设备')
  expect(html).not.toContain('<select')
})

it('没有可操作的选项时不打开空下拉', () => {
  const html = renderToStaticMarkup(createElement(SelectMenu, {
    value: 'gone', options: [{ value: 'pending', label: '待配对', disabled: true }], onChange: () => {}, ariaLabel: '执行设备', placeholder: '所选设备不可用',
  }))
  expect(html).toContain('aria-label="执行设备：所选设备不可用"')
  expect(html).toContain('disabled=""')
})
