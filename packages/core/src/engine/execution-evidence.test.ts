import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { initProject } from '../store/project.js'
import type { NodeDef } from '../types.js'
import { createEngine } from './index.js'
import { validateSchema } from './schema.js'

const evidenceSchema = {
  type: 'object', required: ['cases', 'junitPath', 'exitCode'],
  properties: { cases: { type: 'integer', minimum: 1 }, junitPath: { const: 'junit.xml' }, exitCode: { type: 'integer', const: 0 } },
}

it.each([
  { label: '零用例', evidence: { cases: 0, junitPath: 'junit.xml', exitCode: 0 }, field: 'cases' },
  { label: '缺 JUnit', evidence: { cases: 1, exitCode: 0 }, field: 'junitPath' },
  { label: '缺退出码', evidence: { cases: 1, junitPath: 'junit.xml' }, field: 'exitCode' },
])('resultSchema 覆盖自报通过：$label 不得成功', async ({ evidence, field }) => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-evidence-'))
  try {
    const stores = await initProject(root)
    const { id } = await stores.workspaces.createRequirement({ title: '执行证据' })
    const engine = createEngine({ stores, knowledge: [], profiles: { qa: { role: 'qa', title: 'QA', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'mock' } } },
      harnesses: { mock: { id: 'mock', displayName: 'Mock', available: async () => ({ ok: true }), capabilities: { structuredOutput: true },
        run: async () => ({ ok: true, finalText: '报告成功', structured: { ...evidence, checks: [{ id: 'c1', criterion: '实际执行', pass: true, evidence: '已执行' }] } }) } } })
    const state = await engine.start({ requirementId: id, workflow: { id: 'proof', title: '执行证据', version: '1', stages: [], nodes: [
      { id: 'execute', kind: 'agent', role: 'qa', title: '执行', prompt: '报告实际执行', completion: ['实际执行'], resultSchema: evidenceSchema },
    ] } })
    expect(state.status).toBe('failed')
    expect(state.nodes.execute?.error).toContain(field)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it.each([0, 1])('脚本只认可实际子进程退出和本轮 JUnit：%i 个测试', async (count) => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-runner-gate-'))
  try {
    const stores = await initProject(root)
    const { id } = await stores.workspaces.createRequirement({ title: '执行证据' })
    const execute: NodeDef = { kind: 'script', id: 'execute', title: '执行门禁', run: async (ctx) => {
      const evidenceDir = await mkdtemp(join(root, 'run-'))
      try {
        const junitPath = 'junit.xml'
        const runner = spawnSync(process.execPath, ['-e', `require('node:fs').writeFileSync('junit.xml', ${JSON.stringify(`<testsuite tests="${count}">${count ? '<testcase name="smoke"/>' : ''}</testsuite>`)}); console.log('报告成功')`], { cwd: evidenceDir })
        if (runner.error) throw runner.error
        const xml = await readFile(join(evidenceDir, junitPath), 'utf8')
        const data = { cases: [...xml.matchAll(/<testcase\b/g)].length, junitPath, exitCode: runner.status }
        ctx.log(runner.stdout.toString().trim())
        validateSchema(data, evidenceSchema)
        return { data }
      } finally { await rm(evidenceDir, { recursive: true, force: true }) }
    } }
    const state = await createEngine({ stores, knowledge: [], profiles: {}, harnesses: {} }).start({ requirementId: id,
      workflow: { id: 'real-proof', title: '运行真实门禁', version: '1', stages: [], nodes: [execute] } })
    expect(state.status, state.nodes.execute?.error).toBe(count ? 'succeeded' : 'failed')
    if (!count) expect(state.nodes.execute?.error).toContain('cases')
  } finally { await rm(root, { recursive: true, force: true }) }
})
