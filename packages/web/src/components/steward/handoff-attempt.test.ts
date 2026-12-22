import { afterEach, expect, it, vi } from 'vitest'
import { ApiRequestError } from '../../api/response'
import { finishAttempt, handoffFailure, prepareAttempt } from './handoff-attempt'

afterEach(() => { vi.unstubAllGlobals() })

it('回执丢失时同一标签页原样重试复用编号，不落盘正文，成功后可再次主动交接', async () => {
  const rows = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => rows.get(k), setItem: (k: string, v: string) => rows.set(k, v), removeItem: (k: string) => rows.delete(k) })
  const scope = ['alice', 'submit', 'session', 'msg']
  const first = await prepareAttempt(scope, '私人材料')
  expect(rows.size).toBe(1)
  expect(JSON.stringify([...rows])).not.toMatch(/alice|session|私人材料/)
  expect(handoffFailure(new Error('网络中断'), first).request).toEqual(first)
  expect((await prepareAttempt(scope, '私人材料')).key).toEqual(first.key)
  expect((await prepareAttempt(scope, '新内容')).key).not.toEqual(first.key)
  expect((await prepareAttempt(['bob', ...scope.slice(1)], '私人材料')).key).not.toEqual(first.key)
  finishAttempt(first)
  const next = await prepareAttempt(scope, '私人材料')
  expect(next.key).not.toEqual(first.key)
  expect(handoffFailure(new ApiRequestError(400, '内容无效'), next).request).toBeUndefined()
  expect((await prepareAttempt(scope, '私人材料')).key).not.toEqual(next.key)
})

it('存储不可用时仍能在当前对话框内重试', async () => {
  vi.stubGlobal('sessionStorage', undefined)
  const previous = await prepareAttempt(['a'], 'hello')
  expect(previous.storage).toBeUndefined()
  expect((await prepareAttempt(['a'], 'hello', previous)).key).toBe(previous.key)
})
