import { expect, it } from 'vitest'
import { parseDeviceModels } from './device-models.js'

it('Pi 返回的是提供方与模型的组合，而不是第一列或表头', () => {
  const text = 'Warning: No models match pattern\nprovider model context output\nalpha first 200K 32K\nalpha second 1M 32K\nlegacy:org/model\nNo models match pattern\n'
  expect(parseDeviceModels('pi', text).map(m => m.id)).toEqual(['alpha/first', 'alpha/second', 'legacy/org/model'])
})
it('Cursor 和 OpenCode 的目录不接受诊断行', () => {
  expect(parseDeviceModels('cursor-agent', 'Available models\ncomposer - Composer (default)\nError: open settings')).toEqual([{ id: 'composer', label: 'Composer (default)', origin: 'harness' }])
  expect(parseDeviceModels('opencode', 'Usage: opencode models\nprovider/a\nprovider/a\nprovider/b').map(m => m.id)).toEqual(['provider/a', 'provider/b'])
})
