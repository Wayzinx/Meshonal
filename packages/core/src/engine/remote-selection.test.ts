import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEngine } from './index.js'
import { isRemoteTarget, resolveHarnessSelector, validateWorkflowHarnesses } from './selection.js'
import { agent, defineWorkflow } from '../dsl.js'
import { initProject } from '../store/project.js'
import type { AgentProfile, HarnessAdapter, HarnessRequest, HarnessSelector, MeshonalConfig } from '../types.js'

let dir: string | undefined
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

const localMock: HarnessAdapter = {
  id: 'mock',
  displayName: 'Mock',
  available: async () => ({ ok: true }),
  run: async () => ({ ok: true, finalText: 'local-result' }),
}

const remoteAdapter = (id: string, ok = true, onRun?: (req: HarnessRequest) => Promise<void> | void): HarnessAdapter => ({
  id: `remote:${id}`,
  displayName: `Remote ${id}`,
  capabilities: { toolEvents: true, usage: true },
  available: async () => ok ? { ok: true } : { ok: false, reason: `没有在线的 ${id} 设备` },
  run: async (req, onEvent) => {
    await onRun?.(req)
    onEvent({ type: 'started', model: req.model })
    onEvent({ type: 'tool_call', tool: 'bash', input: 'npm test', phase: 'end', ok: true })
    onEvent({ type: 'usage', usage: { inputTokens: 120, outputTokens: 45 } })
    return { ok: true, finalText: `remote-ok:${id}`, usage: { inputTokens: 120, outputTokens: 45 } }
  },
})

describe('远端 Harness 选择与 DAG 执行', () => {
  it('按 RemoteTarget 区分本地、远端与 any 回退', () => {
    const config: MeshonalConfig = { project: { name: 'test' }, workflows: [] }
    expect(isRemoteTarget(undefined)).toBe(false)
    expect(isRemoteTarget({ locality: 'local' })).toBe(false)
    expect(isRemoteTarget({ locality: 'any' })).toBe(false)
    expect(isRemoteTarget({ locality: 'remote' })).toBe(true)
    expect(isRemoteTarget({ nodeId: 'mac-studio' })).toBe(true)
    expect(isRemoteTarget({ tags: ['gpu'] })).toBe(true)

    const resolver = vi.fn((selector: HarnessSelector) => remoteAdapter(selector.harness))
    expect(resolveHarnessSelector({ harness: 'mock' }, config, { mock: localMock }, undefined, resolver).harness.id).toBe('mock')
    expect(resolver).not.toHaveBeenCalled()

    expect(resolveHarnessSelector({ harness: 'claude-code', target: { locality: 'remote', tags: ['mac'] } }, config, {}, undefined, resolver).harness.id).toBe('remote:claude-code')
    expect(resolveHarnessSelector({ harness: 'antigravity', target: { locality: 'any' } }, config, { mock: localMock }, undefined, resolver).harness.id).toBe('remote:antigravity')
    expect(() => resolveHarnessSelector({ harness: 'claude-code', target: { locality: 'remote' } }, config, {})).toThrow('未接入远端设备池')
  })

  it('DAG 节点可通过 target 路由到远端适配器、传递输入输出清单，并在远端不可用时降级到本地', async () => {
    dir = await mkdtemp(join(tmpdir(), 'meshonal-remote-engine-'))
    const stores = await initProject(dir)
    const req = await stores.workspaces.createRequirement({ title: '跨机编排验证' })
    await stores.workspaces.writeArtifact({
      ref: { workspace: req.id, path: 'inputs/prd.md', kind: 'input' },
      content: '# PRD\n在远端 Mac 执行', author: { type: 'human', id: 'alice' }, reason: '准备测试 PRD',
    })
    const profiles: Record<string, AgentProfile> = {
      dev: { role: 'dev', title: '研发', description: '', instructions: '按 PRD 实现', harness: { harness: 'mock' }, writeScope: ['requirements/**'], skills: [] },
    }
    const seenEnv: Array<Record<string, string> | undefined> = []
    const resolveRemoteHarness = (selector: HarnessSelector): HarnessAdapter | undefined => {
      if (selector.harness === 'claude-code') {
        return remoteAdapter('claude-code', true, async (reqInput) => {
          seenEnv.push(reqInput.env)
          await writeFile(join(reqInput.env!.MESHONAL_WORKSPACE!, 'report.md'), 'remote done')
        })
      }
      if (selector.harness === 'antigravity') return remoteAdapter('antigravity', false)
      return undefined
    }
    const workflow = defineWorkflow({
      id: 'remote-dag', title: '跨机流水线', version: '1', stages: [{ id: 'dev', title: '开发' }],
      nodes: [
        agent({
          id: 'step-remote', title: '远端执行', stage: 'dev', role: 'dev',
          harness: { harness: 'claude-code', target: { locality: 'remote', platform: 'mac' } },
          inputs: [{ path: 'inputs/prd.md', kind: 'input' }],
          outputs: [{ path: 'report.md', kind: 'report' }],
          prompt: '执行远端任务',
        }),
        agent({
          id: 'step-fallback', title: '降级执行', stage: 'dev', role: 'dev', needs: ['step-remote'],
          harness: {
            harness: 'antigravity', target: { locality: 'remote' },
            fallback: [{ harness: 'mock' }],
          },
          prompt: '远端不可用时降级',
        }),
      ],
    })
    validateWorkflowHarnesses(workflow, { config: stores.config, profiles, harnesses: { mock: localMock }, resolveRemoteHarness })
    const engine = createEngine({ stores, profiles, harnesses: { mock: localMock }, knowledge: [], resolveRemoteHarness })
    const run = await engine.start({ workflow, requirementId: req.id })
    expect(run.status).toBe('succeeded')
    expect(run.nodes['step-remote']?.status).toBe('succeeded')
    expect(run.nodes['step-fallback']?.status).toBe('succeeded')
    expect(JSON.parse(seenEnv[0]?.MESHONAL_INPUTS ?? '[]')).toEqual([{ path: 'inputs/prd.md', version: 1, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }])
    expect(JSON.parse(seenEnv[0]?.MESHONAL_EXPECTED_OUTPUTS ?? '[]')).toEqual(['report.md'])
  })
})
