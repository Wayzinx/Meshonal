import { expect, it } from 'vitest'
import { harnessDisplayName, normalizeHarnessKey } from './harness-name'

it('归一化主流 Agent Harness 名称与图标键', () => {
  expect(normalizeHarnessKey('claude-acp')).toBe('claude-code')
  expect(harnessDisplayName('claude-acp')).toBe('Claude Code')
  expect(normalizeHarnessKey('codex-acp')).toBe('codex')
  expect(harnessDisplayName('codex')).toBe('Codex')
  expect(harnessDisplayName('agy')).toBe('Antigravity')
  expect(harnessDisplayName('my-agent')).toBe('my-agent')
  expect(harnessDisplayName(undefined)).toBe('Agent')
})
