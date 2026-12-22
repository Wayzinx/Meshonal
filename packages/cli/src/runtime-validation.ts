import { processBridge } from './bridge.js'
import { findHarness, forEachRoleSelector, missingHarness, selectHarness, validateHarnessSelector, type WorkflowDefinition } from '@meshonal/core'
import { createRemoteHarnessResolver } from '@meshonal/server'
import type { ProjectContext } from './project.js'

export function validateRuntimeWorkflow(context: ProjectContext, workflow: WorkflowDefinition): void {
  const resolveRemote = createRemoteHarnessResolver(context.stores)
  const selectors = { config: context.stores.config, profiles: context.profiles, harnesses: context.harnesses, resolveRemoteHarness: resolveRemote }
  forEachRoleSelector(workflow, (role, selector) => {
    validateHarnessSelector(selectHarness(role, selector, selectors), context.stores.config, context.harnesses, processBridge, resolveRemote)
  })
}

export function validateRuntime(context: ProjectContext, warn?: (message: string) => void): void {
  const resolveRemote = createRemoteHarnessResolver(context.stores)
  if (warn) {
    for (const role of Object.keys(context.profiles)) {
      const selector = findHarness(role, undefined, { config: context.stores.config, profiles: context.profiles })
      // 没指定执行器的角色留着：补上空间默认就能用，真要跑时再报错
      if (!selector) { warn(missingHarness(role)); continue }
      try { validateHarnessSelector(selector, context.stores.config, context.harnesses, processBridge, resolveRemote) }
      catch (error) {
        delete context.profiles[role]
        warn(`跳过角色 ${role}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    for (const workflow of context.workflows) {
      try { validateRuntimeWorkflow(context, workflow) }
      catch (error) { warn(`流程 ${workflow.id} 暂不可运行：${error instanceof Error ? error.message : String(error)}`) }
    }
    return
  }
  const { config } = context.stores
  for (const selector of [...Object.values(config.roles ?? {}), config.scheduling?.harness, ...Object.keys(context.profiles).map(role => findHarness(role, undefined, { config, profiles: context.profiles }))]) {
    if (selector) validateHarnessSelector(selector, config, context.harnesses, processBridge, resolveRemote)
  }
  for (const workflow of context.workflows) validateRuntimeWorkflow(context, workflow)
}
