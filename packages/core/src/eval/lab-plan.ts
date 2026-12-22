import type { EngineDeps } from '../interfaces.js'
import type { ChatMessage, ChatRequest, HarnessAdapter, HarnessSelector } from '../types.js'
import { resolveHarnessSelector } from '../engine/selection.js'
import { canonicalJson, sha256 } from '../util/hash.js'
import { preflightIsolation } from './isolation.js'
import { type LabOrigin, type LabSource } from './lab-source.js'
import { validateLabWorkflow, type LabWorkflow } from './lab-workflow.js'
import { labRedactor, type ReplayChatAdapter, type ReplayContext, type ReplayStep } from './replay-context.js'

export interface LabAgent {
  harness: string
  model?: string
  profile?: string
}

export interface LabOptions {
  targets: Array<LabAgent & { label: string; modelId?: string; provider?: string; native: boolean; simulated: boolean }>
  profiles: Array<{ id: string; title: string; instructions: string }>
}
export interface LabEdit { index: number; content: string | null }
export interface LabPlan {
  origin: LabOrigin
  fingerprint: string
  stepId: string
  mode: 'single' | 'continue'
  edits: LabEdit[]
  instruction?: string
  excludedTools?: string[]
  agents: LabAgent[]
  repeats: number
  workflow: LabWorkflow
  judge?: LabAgent
}

export interface LabVariant {
  id: 'A' | 'A+' | 'B' | 'B+'
  agent: LabAgent
  edited: boolean
  inputHash: string
  recipeKey: string
}

export interface PreparedLab {
  plan: LabPlan
  source: LabSource
  step: ReplayStep
  variants: LabVariant[]
  requests: Map<string, ChatRequest>
  judgeKey?: string
}

export function replayCapable(harness: HarnessAdapter): harness is ReplayChatAdapter {
  return 'chatForReplay' in harness && typeof harness.chatForReplay === 'function'
}

export function labOptions(deps: EngineDeps): LabOptions {
  const targets: LabOptions['targets'] = []
  for (const [id, harness] of Object.entries(deps.harnesses)) {
    const models = harness.capabilities?.modelOverride ? Object.keys(deps.stores.config.models ?? {}) : []
    for (const model of [undefined, ...models]) {
      const selector = { harness: id, model }
      try {
        const resolved = resolveHarnessSelector(selector, deps.stores.config, deps.harnesses, deps.bridge)
        if (resolved.modelConfig?.kind === 'embedding') continue
        const label = [harness.displayName ?? id, model].filter(Boolean).join(' · ')
        targets.push({ ...selector, label, modelId: resolved.model, provider: resolved.provider?.id,
          native: replayCapable(harness), simulated: harness.id === 'mock' })
      } catch { /* 只展示当前空间能解析的组合。 */ }
    }
  }
  const redact = labRedactor(deps.stores)
  return { targets, profiles: Object.entries(deps.profiles).map(([id, p]) => ({ id, title: redact(p.title || id), instructions: redact(p.instructions) })) }
}

export function labSelector(agent: LabAgent): HarnessSelector {
  return { harness: agent.harness, model: agent.model }
}

export function replayInput(context: ReplayContext, step: ReplayStep): ChatRequest {
  if (step.incomplete || !step.messages.length) throw new Error('该步输入不全，无法执行实验')
  const messages = step.messages.map(key => {
    const part = context.parts[key]
    if (part?.kind !== 'message') throw new Error('快照中的消息已缺失')
    return structuredClone(part.value)
  })
  const tools = step.tools && context.parts[step.tools]
  const schema = step.schema && context.parts[step.schema]
  if (step.tools && (!tools || tools.kind !== 'tools') || step.schema && (!schema || schema.kind !== 'schema')) throw new Error('快照缺少工具或结构约束')
  return { model: step.model ?? '', messages, tools: tools && tools.kind === 'tools' ? structuredClone(tools.value) : undefined,
    responseSchema: schema && schema.kind === 'schema' ? structuredClone(schema.value) : undefined,
    temperature: step.temperature, maxOutputTokens: step.maxOutputTokens }
}

function validateHistory(messages: ChatMessage[]) {
  if (!messages.some(m => m.role === 'user' && m.content.trim())) throw new Error('请至少保留一条用户输入')
  const pending = new Set<string>()
  for (const m of messages) {
    if (m.role === 'tool') {
      if (!m.toolCallId || !pending.delete(m.toolCallId)) throw new Error('工具回执缺少对应调用，请成组保留或移除')
    } else {
      if (pending.size) throw new Error('工具调用缺少对应回执，请成组保留或移除')
      for (const call of m.toolCalls ?? []) {
        if (pending.has(call.id) || !call.id) throw new Error('工具调用标识无效')
        pending.add(call.id)
      }
    }
  }
  if (pending.size) throw new Error('工具调用缺少对应回执，请成组保留或移除')
}

function editedInput(original: ChatRequest, plan: LabPlan, edited: boolean, profile?: string) {
  const input = structuredClone(original)
  if (edited) {
    if (plan.excludedTools?.length) {
      input.tools = input.tools?.filter(t => !plan.excludedTools!.includes(t.name))
      if (!input.tools?.length) input.tools = undefined
    }
    const byIndex = new Map(plan.edits.map(edit => [edit.index, edit.content]))
    input.messages = input.messages.filter((m, i) => {
      const content = byIndex.get(i)
      if (content === null) return false
      if (content !== undefined) m.content = content
      return true
    })
  }
  const extra = [profile, edited && plan.instruction].filter(Boolean).join('\n\n')
  if (extra) {
    const system = input.messages.find(m => m.role === 'system')
    if (system) system.content += '\n\n' + extra
    else input.messages.unshift({ role: 'system', content: extra })
  }
  validateHistory(input.messages)
  return input
}

function normalizeEdits(raw: LabPlan, input: ChatRequest, deps: EngineDeps) {
  const redact = labRedactor(deps.stores)
  const clean = (text: string) => {
    if (typeof text !== 'string' || text.length > 256_000 || redact(text) !== text) throw new Error('请检查编辑内容的长度并移除凭据')
    return text
  }
  const seen = new Set<number>()
  if (!Array.isArray(raw.edits) || raw.edits.length > 256) throw new Error('本次最多编辑 256 条消息')
  const edits = raw.edits.map(e => {
    if (!e || !Number.isInteger(e.index) || !input.messages[e.index] || seen.has(e.index)) throw new Error('编辑位置无效或重复')
    seen.add(e.index)
    return { index: e.index, content: e.content === null ? null : clean(e.content) }
  }).filter(e => e.content !== input.messages[e.index]!.content)
  let excludedTools: string[] | undefined
  if (raw.excludedTools !== undefined) {
    if (!Array.isArray(raw.excludedTools) || raw.excludedTools.some(name => !input.tools?.some(t => t.name === name))) throw new Error('只能从分支中移除本轮已有的工具')
    excludedTools = [...new Set(raw.excludedTools)].sort()
  }
  return { edits, excludedTools, instruction: raw.instruction === undefined ? undefined : clean(raw.instruction).trim() || undefined }
}

export async function prepareLab(deps: EngineDeps, source: LabSource, raw: LabPlan): Promise<PreparedLab> {
  if (source.fingerprint !== raw.fingerprint || canonicalJson(raw.origin) !== canonicalJson(source.origin)) throw new Error('输入版本已变化，请刷新后重新确认')
  const step = source.context.steps.find(s => s.id === raw.stepId)
  if (!step) throw new Error('请求的回放步骤不存在')
  if (!Number.isInteger(raw.repeats) || raw.repeats < 1 || raw.repeats > 5) throw new Error('重复次数应为 1 至 5')
  if (raw.mode !== 'single' && raw.mode !== 'continue') throw new Error('回放方式无效')
  if (!Array.isArray(raw.agents) || ![1, 2].includes(raw.agents.length)) throw new Error('请选择一或两个 Agent')
  const options = labOptions(deps)
  const normalize = (a: LabAgent): LabAgent => {
    const found = options.targets.find(t => t.harness === a?.harness && t.model === a.model)
    if (!found || (a.profile !== undefined && !Object.hasOwn(deps.profiles, a.profile))) throw new Error('请选择此空间已配置的 Agent、模型或角色')
    return { harness: found.harness, model: found.model, profile: a.profile }
  }
  const agents = raw.agents.map(normalize)
  const identity = (a: LabAgent) => {
    const r = resolveHarnessSelector(labSelector(a), deps.stores.config, deps.harnesses, deps.bridge)
    return { harness: r.harness.id, provider: r.provider?.id, model: r.model }
  }
  const keyFor = (a: LabAgent) => sha256(canonicalJson({ ...identity(a), role: options.profiles.find(p => p.id === a.profile)?.instructions || undefined }))
  if (agents.length === 2 && keyFor(agents[0]!) === keyFor(agents[1]!)) throw new Error('A 和 B 使用了相同的执行器、模型及角色说明，请更换一项')
  const workflow = validateLabWorkflow(raw.workflow, labRedactor(deps.stores))
  const judge = workflow.nodes.some(n => n.kind === 'judge') ? normalize(raw.judge!) : undefined
  if (judge) {
    const j = identity(judge)
    if (judge.profile || j.harness === 'mock' || agents.some(a => {
      const r = identity(a)
      return r.model && j.model ? r.model === j.model : r.harness === j.harness
    })) throw new Error('请选择独立于被测 Agent 的裁判模型，模拟执行器不能担任裁判')
  }
  const original = replayInput(source.context, step)
  const plan: LabPlan = { origin: source.origin, fingerprint: source.fingerprint, stepId: step.id, workflow, mode: raw.mode,
    repeats: raw.repeats, agents, judge, ...normalizeEdits(raw, original, deps) }
  const variants: LabVariant[] = []
  const requests = new Map<string, ChatRequest>()
  if (plan.excludedTools?.length && agents.some(a => !replayCapable(deps.harnesses[a.harness]!))) {
    throw new Error('外部执行器无法控制内部工具清单，请还原工具或仅选择原生模型')
  }
  for (const [i, agent] of agents.entries()) {
    const profile = options.profiles.find(p => p.id === agent.profile)
    for (const edited of plan.edits.length || plan.instruction || plan.excludedTools?.length ? [false, true] : [false]) {
      const input = editedInput(original, plan, edited, profile?.instructions)
      input.model = identity(agent).model ?? ''
      const id = (i ? edited ? 'B+' : 'B' : edited ? 'A+' : 'A')
      const inputHash = sha256(canonicalJson({ ...input, model: undefined }))
      const recipeKey = sha256(canonicalJson({ inputHash, agentKey: keyFor(agent), mode: plan.mode, source: plan.fingerprint }))
      variants.push({ id, agent, edited, inputHash, recipeKey })
      requests.set(id, input)
    }
  }
  for (const id of new Set([...agents.map(a => a.harness), ...(judge ? [judge.harness] : [])])) {
    const isolation = await preflightIsolation(deps, deps.harnesses[id]!)
    if (!isolation.ok) throw new Error(id + ' 暂不能只读回放。' + isolation.reasons?.join('，'))
  }
  return { source, plan, step, variants, requests, judgeKey: judge && keyFor(judge) }
}
