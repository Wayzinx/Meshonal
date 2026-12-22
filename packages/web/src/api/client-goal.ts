import type { GoalSource } from './source-goal'

const enc = encodeURIComponent

/** 需求目标与验收接口的 HTTP 实现（docs/design/48 §2）。 */
export function createGoalHttp(req: <T>(method: string, path: string, body?: unknown) => Promise<T>): GoalSource {
  const at = (id: string, rest = '') => `/requirements/${enc(id)}/goal${rest}`
  return {
    updateGoal: (id, body) => req('PATCH', at(id), body),
    addGoalEvidence: (id, body) => req('POST', at(id, '/evidence'), body),
    acceptGoal: (id, body) => req('POST', at(id, '/accept'), body),
    reopenGoal: (id, expectedVersion) => req('POST', at(id, '/reopen'), { expectedVersion }),
    setGoalDrive: (id, action) => req('PATCH', at(id, '/drive'), { action }),
  }
}
