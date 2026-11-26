import type { CommandInfo, CommandRunResponse } from '../api.js'
import type { SpaceMember } from '../types.js'
import { validateSchema } from '../engine/schema.js'
import type { CommandContext, CommandDeps, CommandInputs, CommandRegistry, CommandSpec } from './contracts.js'
import { createRequirementFull, crudCommandSpecs, requirementCreateReason } from './crud-commands.js'
import { knowledgeCommandSpecs } from './knowledge-commands.js'
import { commandSchemas, objectSchema } from './schema.js'
import { goalContext, recordGoalProgress } from '../goals/service.js'
import type { GoalProgressInput } from '../goals/types.js'
export type * from './contracts.js'

import { requireRole } from './permissions.js'
export { requireRole } from './permissions.js'
export function createCommandRegistry(deps: CommandDeps): CommandRegistry {
  const { stores } = deps
  const invoke = <K extends keyof CommandInputs>(name: K): CommandSpec['handler'] => async (input, context) => {
    const handler = deps[name] as ((input: CommandInputs[K], context: CommandContext) => Promise<unknown>) | undefined
    if (!handler) throw new Error(`命令处理器未接入：${name}`)
    return handler(input as unknown as CommandInputs[K], context)
  }
  const define = (id: keyof typeof commandSchemas, title: string, risk: CommandInfo['risk'], handler: CommandSpec['handler'], minRole: SpaceMember['role'] = risk === 'read' ? 'viewer' : 'member'): CommandSpec =>
    ({ id, title, risk, kind: risk === 'read' ? 'query' : 'command', minRole, input: commandSchemas[id], handler })
  const specs = [
    define('requirement.status', '需求状态', 'read', async (input) => stores.workspaces.getRequirement(input.requirementId as string)),
    define('run.status', '运行状态', 'read', async (input) => stores.runs.get(input.runId as string)),
    define('attention.list', '待办列表', 'read', async (input) => stores.attention.list(input)),
    define('lessons.list', '经验列表', 'read', async (input) => stores.lessons?.list(input) ?? []),
    define('requirement.create', '创建需求', 'write', async (input, context) => createRequirementFull(deps, input as unknown as import('../api.js').RequirementCreateRequest, context)),
    define('route.preview', '路由预览', 'read', invoke('route')),
    define('run.start', '启动运行', 'write', invoke('startRun')),
    define('run.resume', '继续运行', 'write', invoke('resumeRun')),
    define('run.retry', '重试失败节点', 'write', invoke('retryRun')),
    define('run.cancel', '取消运行', 'dangerous', invoke('cancelRun'), 'maintainer'),
    define('attention.answer', '回答待办', 'write', invoke('answerAttention')),
    define('task.dispatch', '派发任务', 'write', invoke('dispatchTask')),
    define('review.dispose', '处置评审问题', 'write', invoke('disposeReview')),
    define('lesson.status', '修改经验状态', 'write', invoke('setLessonStatus'), 'maintainer'),
    { id: 'goal.read', title: '读取需求目标', risk: 'read', kind: 'query', minRole: 'viewer',
      input: objectSchema({ requirementId: { type: 'string', minLength: 1 } }, ['requirementId']),
      handler: (input: Record<string, unknown>) => goalContext(stores, input.requirementId as string) } satisfies CommandSpec,
    { id: 'goal.progress', title: '登记目标进展', risk: 'write', kind: 'command', minRole: 'member',
      input: { ...objectSchema({ requirementId: { type: 'string', minLength: 1 }, criterionId: { type: 'string' }, path: { type: 'string' },
        version: { type: 'integer', minimum: 1 }, runId: { type: 'string' }, note: { type: 'string' }, nextAction: { type: ['string', 'null'] },
        complete: { type: 'boolean' }, expectedVersion: { type: 'integer', minimum: 1 } }, ['requirementId']), additionalProperties: false },
      handler: (input: Record<string, unknown>, context: CommandContext) => {
        if (context.actor.type !== 'human' && (context.actor.type !== 'agent' || context.actor.role !== 'lead' || context.requirementScope !== input.requirementId)) {
          throw new Error('Agent 只能通过当前需求的 Lead 回合登记进展')
        }
        return recordGoalProgress(stores, input.requirementId as string, input as unknown as GoalProgressInput, context.actor)
      } } satisfies CommandSpec,
    ...crudCommandSpecs(deps),
    ...knowledgeCommandSpecs(stores),
    ...(deps.extensions ?? []),
  ]
  const commands = new Map(specs.map((spec) => [spec.id, spec]))
  if (commands.size !== specs.length) throw new Error('命令 id 重复')
  return {
    list: () => specs.map(({ handler: _handler, ...info }) => structuredClone(info)),
    async run(id, input, context) {
      let response: CommandRunResponse
      // 只读命令不进空间审计：设置页、列表一打开就会调，只会刷屏并反复改写审计日志
      let read = false
      try {
        const spec = commands.get(id)
        if (!spec) throw new Error(`命令不存在：${id}`)
        read = spec.risk === 'read'
        validateSchema(input, spec.input)
        requireRole(stores, context.actor, spec.minRole ?? 'member', id)
        if (id === 'requirement.create') context = { ...context, reason: requirementCreateReason(input as unknown as import('../api.js').RequirementCreateRequest, context.reason) }
        if (spec.risk !== 'read' && !context.reason?.trim()) throw new Error('写操作必须说明原因')
        if (['attention.answer', 'review.dispose'].includes(id) && context.actor.type !== 'human') throw new Error('必须由人显式处理')
        if (!read) await deps.audit({ id, input, ...context, phase: 'requested' })
        const result = await spec.handler(input, context)
        response = { ok: true, message: `${spec.title}已执行`, result }
      } catch (error) {
        response = { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
      if (!read) await deps.audit({ id, input, ...context, phase: 'finished', response })
      return response
    },
  }
}
