import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLeadRuntime, eventLogSizes, findHarness, lastEventSeq, watchRunAppends, type LeadPresence, type AttentionItem, type RoomMessage } from '@meshonal/core'
import { runtimeCommands } from './command-runtime.js'
import { workflowStore, routingWorkflows } from '@meshonal/server'
import { createRunEngine, loadRuntime, resolveWorkflow, templatesDir, type ProjectContext } from './project.js'

export async function createProjectLead(
  context: ProjectContext,
  onPresence?: (id: string, presence: LeadPresence) => void | Promise<void>,
  extra?: {
    onRunSettled?: (state: import('@meshonal/core').RunState) => void | Promise<void>
    autoContinueOnAttention?: boolean
    onBeforeAttention?: (item: AttentionItem) => Promise<boolean>
    onAttentionHandled?: (item: AttentionItem) => void
    requestStewardReview?: import('@meshonal/core').LeadRuntimeOptions['requestStewardReview']
  },
) {
  const source = workflowStore(context.stores)
  const instructions = context.profiles.lead?.instructions ?? await readFile(join(templatesDir, 'agents', 'lead.md'), 'utf8')
  const commands = runtimeCommands(context, () => ({
    executeAction: runtime.executeAction,
    onAttention: async (item) => (await extra?.onBeforeAttention?.(item)) || runtime.onAttention(item),
  }), extra?.onAttentionHandled)
  const selector = findHarness('lead', undefined, { config: context.stores.config, profiles: context.profiles })
  const runtime = createLeadRuntime({
    commands, onPresence,
    autoContinueOnAttention: extra?.autoContinueOnAttention ?? (selector !== undefined && selector.harness !== 'mock'),
    onRunSettled: extra?.onRunSettled,
    requestStewardReview: extra?.requestStewardReview,
    stores: context.stores, harnesses: context.harnesses, profiles: context.profiles, instructions,
    engineFactory: (deps) => createRunEngine({ ...context, ...deps }),
    workflows: {
      list: () => routingWorkflows(context.stores),
      load: async (id) => resolveWorkflow(await loadRuntime(context.stores.projectDir), id),
      get: source.get,
      replaceSource: (id, request) => source.replaceSource(id, { ...request, reason: `${request.reason ?? 'Lead 提案'}；onBehalfOf ${JSON.stringify(request.onBehalfOf)}` }),
    },
  })
  return { ...runtime, commands }
}
export type ProjectLead = Awaited<ReturnType<typeof createProjectLead>>

export async function postToLead(context: ProjectContext, requirementId: string, message: RoomMessage): Promise<void> {
  const lead = await createProjectLead(context)
  await lead.onMessage(requirementId, message)
  await lead.drain()
}

export async function answerLead(context: ProjectContext, item: AttentionItem): Promise<boolean> {
  const run = await context.stores.runs.get(item.runId)
  if (run?.workflowId !== 'lead' && !run?.workflowId.startsWith('task:')) return false
  const lead = await createProjectLead(context)
  const handled = await lead.onAttention(item)
  await lead.drain()
  return handled
}

/** 别的进程（命令行跑的流程）写的事件没有通知，隔这么久看一眼哪些日志变长了。 */
const FOREIGN_SCAN_MS = 2000

/** 把载入之后的新事件逐条交给 Lead。按运行串行处理，停止时等待正在投影的消息落盘。 */
export async function watchLeadEvents(context: ProjectContext, lead: ProjectLead): Promise<() => Promise<void>> {
  const { events, meshonalDir } = context.stores
  let sizes = await eventLogSizes(meshonalDir)
  const cursors = new Map([...sizes.keys()].map((runId) => [runId, lastEventSeq(meshonalDir, runId)]))
  const dirty = new Set<string>(), failed = new Set<string>()
  let pumping: Promise<void> | undefined, closed = false
  const pump = async () => {
    // 处理途中又标脏的会接着遍历到
    for (const runId of dirty) {
      dirty.delete(runId)
      try {
        for (const event of await events.read(runId, { afterSeq: cursors.get(runId) ?? 0 })) {
          await lead.onRunEvent(runId, event)
          cursors.set(runId, event.seq)
        }
      } catch (error) {
        failed.add(runId)
        process.stderr.write(`Lead 进度消息失败：${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
  }
  const wake = (runId: string) => {
    dirty.add(runId)
    if (closed || pumping) return
    pumping = pump().finally(() => { pumping = undefined; for (const next of dirty) { wake(next); break } })
  }
  // 执行器的消息、工具调用、用量占了九成以上，Lead 不看；不为它们读日志
  const unwatch = watchRunAppends(meshonalDir, (runId, type) => { if (!type.startsWith('harness.')) wake(runId) })
  let scanning: Promise<void> | undefined
  const timer = setInterval(() => {
    scanning ??= eventLogSizes(meshonalDir).then((next) => {
      const grown = [...next].filter(([runId, size]) => size !== sizes.get(runId)).map(([runId]) => runId)
      sizes = next
      // 上次没处理成的也在这里重试
      for (const runId of [...grown, ...failed]) { failed.delete(runId); wake(runId) }
    }).catch((error: unknown) => { process.stderr.write(`查看运行日志失败：${error instanceof Error ? error.message : String(error)}\n`) }).finally(() => { scanning = undefined })
  }, FOREIGN_SCAN_MS)
  timer.unref()
  return async () => { closed = true; unwatch(); clearInterval(timer); await scanning; await pumping; await lead.drain() }
}

export function leadEvents(context: ProjectContext, lead: ProjectLead): ProjectContext {
  const events = context.stores.events
  const runs = Object.create(context.stores.runs) as typeof context.stores.runs
  runs.list = async (filter) => (await context.stores.runs.list(filter)).filter((run) => (run as { kind?: string }).kind !== 'task' && run.workflowId !== 'lead' && !run.workflowId.startsWith('task:'))
  return { ...context, stores: { ...context.stores, runs, events: {
    append: async (runId, input) => { const event = await events.append(runId, input); await lead.onRunEvent(runId, event); return event },
    read: events.read.bind(events), subscribe: events.subscribe.bind(events), verify: events.verify.bind(events),
  } } }
}
