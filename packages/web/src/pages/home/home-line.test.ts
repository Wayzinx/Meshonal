import { describe, expect, it } from 'vitest'
import type { NeedItem, RequirementSummary } from '@meshonal/core'
import { homeLine } from './home-line'

const req = (flow: 'running' | 'finished') => ({ id: flow, status: 'active', outcome: { flow, acceptance: { status: 'none', met: 0, total: 0 } }, recentRuns: [] }) as unknown as RequirementSummary
const needs = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `${i}` }) as NeedItem)

describe('首页一句现状', () => {
  it('先说等人处理的，再说在跑的', () => {
    expect(homeLine({ requirements: [req('running'), req('finished')], needs: needs(2) }, 3)).toBe('2 件事等人处理 · 1 个需求在跑')
  })
  it('空空间说清缺什么，不说没事', () => {
    expect(homeLine({ requirements: [], needs: [] }, 0)).toBe('还没有流水线 · 还没有需求')
    expect(homeLine({ requirements: [], needs: needs(1) }, undefined)).toBe('还没有需求 · 1 件事等人处理')
  })
  it('都没有才说没有等人处理的事', () => {
    expect(homeLine({ requirements: [req('finished')] }, 2)).toBe('没有等人处理的事')
  })
})
