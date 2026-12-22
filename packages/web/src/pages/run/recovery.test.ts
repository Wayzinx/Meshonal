import { expect, it } from 'vitest'
import { isEnvFailure, recoveryPlan, selectedRetries } from './recovery'

it('认证 / 环境类错误先引导去检查模型与 Harness（TF-013）', () => {
  expect(isEnvFailure('Claude Code：Failed to authenticate: OAuth session expired and could not be refreshed')).toBe(true)
  expect(isEnvFailure('spawn claude ENOENT')).toBe(true)
  expect(isEnvFailure('401 Unauthorized: invalid API key')).toBe(true)
  expect(isEnvFailure('模型登录已过期')).toBe(true)
})

it('普通业务失败仍只给重试（TF-013）', () => {
  expect(isEnvFailure('测试用例第 3 条未通过')).toBe(false)
  expect(isEnvFailure('')).toBe(false)
  expect(isEnvFailure(undefined)).toBe(false)
})

it('只重试勾选且仍失败的节点，检查每个错误并保留已成功节点', () => {
  const nodes = [
    { id: 'setup', status: 'succeeded' }, { id: 'check', status: 'failed', error: '断言失败' },
    { id: 'publish', status: 'blocked', error: '登录已过期' }, { id: 'verify', status: 'running' },
  ]
  const plan = recoveryPlan(nodes, false)
  expect(plan.targets.map(n => n.id)).toEqual(['check', 'publish'])
  expect(plan.succeeded).toBe(1)
  expect(plan.envFailure).toBe(true)
  expect(selectedRetries(nodes, ['setup', 'publish', 'deleted', 'publish', 'verify'])).toEqual(['publish'])
  expect(selectedRetries([{ id: 'check', status: 'succeeded' }], ['check'])).toEqual([])
  expect(recoveryPlan(nodes, true).targets.map(n => n.id)).toEqual(['verify'])
})
