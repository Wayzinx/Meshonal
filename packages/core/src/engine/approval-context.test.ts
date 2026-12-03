import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import type { WorkflowDefinition } from '../types.js'
import { createEngine } from './index.js'

it('平台确认进入执行提示，不改旧 manifest 或信任其中的批准标记', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-platform-approval-'))
  try {
    const stores = await initProject(root)
    const { id } = await stores.workspaces.createRequirement({ title: '审批绑定执行' })
    const operator = { type: 'human', id: 'operator' } as const
    const manifest = { workspace: id, path: 'scope/execution-manifest.json' }
    const draft = JSON.stringify({ approved: false, scope: 'QA' })
    const ref = await stores.workspaces.writeArtifact({ ref: manifest, content: draft, author: operator, kind: 'input', reason: '导入待确认范围' })
    let prompt = ''
    const engine = createEngine({ stores, knowledge: [], profiles: { qa: { role: 'qa', title: 'QA', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'mock' } } },
      harnesses: { mock: { id: 'mock', displayName: 'Mock', available: async () => ({ ok: true }), run: async (input) => {
        prompt = input.prompt
        return { ok: true, finalText: '按审批执行' }
      } } } })
    const workflow: WorkflowDefinition = { id: 'scope', version: '1', title: '确认范围后执行', stages: [], nodes: [
      { id: 'confirm-scope', kind: 'human', title: '确认范围', ask: '同意 QA 执行？', form: 'approve', inputs: [{ path: manifest.path }] },
      { id: 'execute', kind: 'agent', role: 'qa', title: '执行', needs: ['confirm-scope'], inputs: [{ path: manifest.path }], prompt: '仅按批准范围执行' },
    ] }
    const waiting = await engine.start({ requirementId: id, workflow })
    expect(waiting.status).toBe('waiting_human')
    expect(prompt).toBe('')
    const [request] = await stores.attention.list({ pending: true, requirementId: id })
    await stores.attention.answer(request!.requestId, { by: operator, decision: 'approve', answer: '仅批准 QA', boundTo: [ref] })
    expect((await engine.resume(waiting.runId, workflow)).status).toBe('succeeded')
    expect(prompt).toContain(draft)
    expect(prompt).toContain(`"requestId":"${request!.requestId}"`)
    expect(prompt).toContain('"decision":"approve"')
    expect(prompt).toContain('"answer":"仅批准 QA"')
    expect(prompt).toContain('"stale":false')
    expect((await stores.workspaces.readArtifact(manifest))?.toString()).toBe(draft)
    expect((await stores.workspaces.listArtifacts(id)).find((row) => row.path === manifest.path)?.versions).toHaveLength(1)
  } finally { await rm(root, { recursive: true, force: true }) }
})
