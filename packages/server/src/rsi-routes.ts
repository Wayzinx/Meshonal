import { analyzeSpaceRsi, runRsiAction, type RsiQuickActionKind } from '@meshonal/core'
import { actor, body, HttpError } from './http.js'
import type { Handler } from './routes.js'

const VALID_ACTIONS = new Set<RsiQuickActionKind>([
  'harvest_lessons',
  'seed_kb_from_decisions',
  'reset_harness_circuits',
  'enable_goal_drive',
])

export function rsiRoutes(register: (method: string, path: string, handler: Handler) => void): void {
  register('GET', '/api/rsi/report', ({ stores }) => analyzeSpaceRsi(stores))
  register('POST', '/api/rsi/actions', async ({ stores, request }) => {
    const input = await body(request)
    const kind = typeof input.kind === 'string' ? (input.kind as RsiQuickActionKind) : undefined
    if (!kind || !VALID_ACTIONS.has(kind)) throw new HttpError(400, '不支持的 RSI 优化动作')
    return runRsiAction(stores, kind, actor(request, stores))
  })
}
