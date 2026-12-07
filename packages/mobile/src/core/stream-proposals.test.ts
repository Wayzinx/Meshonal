import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Proposal } from '@meshonal/core'
import { confirmTargetOf } from './proposals'
import { openSseStream } from './sse'

/** 按 RN 的 XMLHttpRequest 行为模拟：abort() 会把 status 清成 0（RN XMLHttpRequest._reset）。 */
class FakeXhr {
  static HEADERS_RECEIVED = 2
  static DONE = 4
  static last: FakeXhr | undefined
  readyState = 0
  status = 0
  responseText = ''
  onreadystatechange: (() => void) | null = null
  onprogress: (() => void) | null = null
  onerror: (() => void) | null = null
  ontimeout: (() => void) | null = null
  constructor() {
    FakeXhr.last = this
  }
  open() {}
  setRequestHeader() {}
  send() {}
  abort() {
    this.status = 0
  }
  respond(status: number) {
    this.status = status
    this.readyState = FakeXhr.HEADERS_RECEIVED
    this.onreadystatechange?.()
  }
  push(text: string) {
    this.responseText += text
    this.onprogress?.()
  }
  close() {
    this.readyState = FakeXhr.DONE
    this.onreadystatechange?.()
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('mobile SSE over XHR', () => {
  it('401 时把真实状态码交给 onAuthError（abort 会清零 status）', () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const onAuthError = vi.fn()
    const stop = openSseStream({ url: 'http://hub/stream', headers: {}, onEvent: () => undefined, onAuthError })
    FakeXhr.last!.respond(401)
    expect(onAuthError).toHaveBeenCalledWith(401)
    stop()
  })

  it('200 后立刻断开不清零退避，收到事件才清零', () => {
    vi.useFakeTimers()
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const events: unknown[] = []
    const stop = openSseStream({ url: 'http://hub/stream', headers: {}, onEvent: (e) => events.push(e), baseRetryMs: 100, maxRetryMs: 10_000 })
    const delays: number[] = []
    for (let i = 0; i < 3; i++) {
      const xhr = FakeXhr.last!
      xhr.respond(200)
      xhr.close()
      const before = Date.now()
      while (FakeXhr.last === xhr) vi.advanceTimersByTime(10)
      delays.push(Date.now() - before)
    }
    expect(delays[1]!).toBeGreaterThan(delays[0]!)
    expect(delays[2]!).toBeGreaterThan(delays[1]!)

    const xhr = FakeXhr.last!
    xhr.respond(200)
    xhr.push('data: {"type":"done"}\n\n')
    xhr.close()
    const before = Date.now()
    while (FakeXhr.last === xhr) vi.advanceTimersByTime(10)
    expect(events).toEqual([{ type: 'done' }])
    expect(Date.now() - before).toBeLessThanOrEqual(110)
    stop()
  })
})

describe('proposal confirm target', () => {
  const command = (commandId: string, input: Record<string, unknown>) => ({ kind: 'command', commandId, input }) as Proposal['steps'][number]

  it('删除类不论风险都要输入目标，高风险取首步目标，其余不需要', () => {
    expect(confirmTargetOf({ risk: 'medium', steps: [command('steward.workflow.remove', { id: 'wf-review' })] })).toBe('wf-review')
    expect(confirmTargetOf({ risk: 'high', steps: [command('config.patch', { spaceId: 'alpha' })] })).toBe('alpha')
    expect(confirmTargetOf({ risk: 'low', steps: [command('requirement.create', { title: 'x' })] })).toBeUndefined()
  })
})
