import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createEngine,
  initProject,
  recordEgressReceipt,
  type AgentProfile,
  type HarnessAdapter,
} from '@meshonal/core'
import { createServer, type RunningServer } from './index.js'

const roots: string[] = []
const servers: RunningServer[] = []
let prevVaultDir: string | undefined

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.close()))
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
  vi.unstubAllEnvs()
  if (prevVaultDir === undefined) delete process.env.MESHONAL_VAULT_DIR
  else process.env.MESHONAL_VAULT_DIR = prevVaultDir
})

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-doc37-41-http-'))
  roots.push(root)
  const vaultDir = join(root, 'vault')
  prevVaultDir = process.env.MESHONAL_VAULT_DIR
  process.env.MESHONAL_VAULT_DIR = vaultDir

  const stores = await initProject(root, { name: 'doc37-41-http' })
  const req = await stores.workspaces.createRequirement({ title: '设计文档 37-41 HTTP 集成验证' })
  const profiles: Record<string, AgentProfile> = {
    dev: {
      role: 'dev',
      title: 'Dev',
      description: '',
      instructions: '',
      skills: [],
      writeScope: ['**'],
      harness: { harness: 'mock', model: 'mock' },
    },
  }
  const harness: HarnessAdapter = {
    id: 'mock',
    displayName: 'mock',
    available: async () => ({ ok: true }),
    run: async () => ({ ok: true, finalText: 'ok' }),
  }

  const state = await createEngine({
    stores,
    profiles,
    harnesses: { mock: harness },
    knowledge: [],
  }).start({
    requirementId: req.id,
    workflow: {
      id: 'flow-37',
      title: 'Doc 37 Flow',
      version: '1',
      stages: [],
      nodes: [
        {
          kind: 'script',
          id: 'write',
          title: '生成初稿',
          outputs: [{ path: 'spec.md', kind: 'spec' }],
          run: async ctx => {
            await writeFile(join(ctx.workspaceDir, 'spec.md'), '# 规格\n第一行原文\n第二行保留\n')
          },
        },
      ],
    },
  })
  expect(state.status).toBe('succeeded')

  // 写入 v2 以便测试修订对比与行内锚点校验
  await stores.workspaces.writeArtifact({
    ref: { workspace: req.id, path: 'spec.md' },
    kind: 'spec',
    content: '# 规格\n第一行修订\n第二行保留\n第三行新增\n',
    author: { type: 'human', id: 'alice' },
    reason: '修订规格',
  })

  const server = await createServer({
    projectDir: root,
    port: 0,
    resolveRuntime: fresh => ({ stores: fresh, profiles, harnesses: { mock: harness }, knowledge: [] }),
  })
  servers.push(server)

  const call = async (path: string, method = 'GET', input?: unknown, expectedStatus = 200) => {
    const res = await fetch(server.url + path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: JSON.stringify(input ?? {}) }),
    })
    const data = await res.json()
    expect(res.status, `${method} ${path} -> ${JSON.stringify(data)}`).toBe(expectedStatus)
    return data
  }

  return { root, stores, req, state, server, call }
}

describe('docs/design 37-41 HTTP routes integration', () => {
  it('Doc 37: 修订对比、锚点批注、批量回灌与章节导读', async () => {
    const f = await createFixture()

    const diff = await f.call(`/api/requirements/${f.req.id}/artifacts/diff?path=spec.md&from=1&to=2`)
    expect(diff.fromVersion).toBe(1)
    expect(diff.toVersion).toBe(2)
    expect(diff.added).toBeGreaterThan(0)

    const comment = await f.call(`/api/requirements/${f.req.id}/comments`, 'POST', {
      path: 'spec.md',
      version: 2,
      kind: 'replace',
      body: '请改为更明确的术语',
      replacement: '第一行正式修订',
      anchor: {
        scope: 'artifact',
        path: 'spec.md',
        version: 2,
        startLine: 2,
        endLine: 2,
        quote: '第一行修订',
      },
    })
    expect(comment.kind).toBe('replace')
    expect(comment.anchorStatus).toBe('valid')

    const batch = await f.call(`/api/requirements/${f.req.id}/annotations/batch`, 'POST', {
      summary: '评审批注汇总',
      target: { kind: 'lead' },
      items: [
        {
          path: 'spec.md',
          version: 2,
          kind: 'comment',
          body: '第三行需要补充验收标准',
          severity: 'major',
          anchor: {
            scope: 'artifact',
            path: 'spec.md',
            version: 2,
            startLine: 4,
            endLine: 4,
            quote: '第三行新增',
          },
        },
      ],
    })
    expect(batch.comments).toHaveLength(1)
    expect(batch.comments[0].anchorStatus).toBe('valid')
    expect(batch.feedbackPrompt).toContain('第三行需要补充验收标准')
    expect(batch.batchId).toBeTruthy()

    const guide = await f.call(`/api/runs/${f.state.runId}/nodes/write/guided-review`, 'POST', { force: true })
    expect(guide.chapters.length).toBeGreaterThan(0)
    expect(guide.chapters.some((c: { hunks: Array<{ path: string }> }) => c.hunks.some(h => h.path.includes('spec.md')))).toBe(true)
    expect(guide.uncoveredFiles).toEqual([])
  })

  it('Doc 38-40: 隐私脱敏试测、外发哈希链校验与运行时底座探测', async () => {
    const f = await createFixture()

    const sample = 'token=sk-proj-1234567890abcdef1234567890 mail=alice@acme-corp.io doc=dev@example.com'
    const privacy = await f.call('/api/space/bridge/privacy/test', 'POST', {
      text: sample,
      config: { enabled: true },
    })
    expect(privacy.maskedText).not.toContain('sk-proj-1234567890abcdef1234567890')
    expect(privacy.maskedText).not.toContain('alice@acme-corp.io')
    expect(privacy.maskedText).toContain('dev@example.com')
    expect(privacy.restoredText).toBe(sample)
    expect(privacy.matches.length).toBeGreaterThanOrEqual(2)

    await recordEgressReceipt(f.stores.meshonalDir, {
      sink: 'github',
      urlOrHost: 'https://api.github.com/repos/org/repo/pulls/1',
      method: 'POST',
      payload: 'pr body',
    })
    const verify = await f.call('/api/space/security/egress/verify')
    expect(verify.ok).toBe(true)
    expect(verify.count).toBe(1)

    expect(await f.call('/api/space/devices/external-sessions')).toEqual([])
    const engine = await f.call('/api/space/runtime/engine')
    expect(['direct', 'herdr']).toContain(engine.engine)
    expect(typeof engine.available).toBe('boolean')
  })

  it('仅在管理员允许的项目中返回该项目会话的最小字段', async () => {
    const f = await createFixture()
    const home = join(f.root, 'fixture-home')
    const sessions = join(home, '.codex', 'sessions')
    const other = await mkdtemp(join(tmpdir(), 'external-session-other-')); roots.push(other)
    await mkdir(sessions, { recursive: true })
    for (const [sessionId, cwd] of [['this-project', f.root], ['other-project', other]] as const) {
      await writeFile(join(sessions, `${sessionId}.jsonl`), JSON.stringify({ sessionId, cwd, text: 'fixture transcript' }))
    }
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('MESHONAL_SESSION_DISCOVERY_ROOTS', await realpath(f.root))
    expect(await f.call('/api/space/devices/external-sessions')).toEqual([{
      harness: 'codex', sessionId: 'this-project', projectName: expect.any(String), updatedAt: expect.any(String),
    }])
    vi.stubEnv('MESHONAL_SESSION_DISCOVERY_ROOTS', await realpath(other))
    expect(await f.call('/api/space/devices/external-sessions')).toEqual([])
  })

  it('Doc 41: 成员加密凭据库、三级授权规则、跨运行预算与空间导入导出', async () => {
    const f = await createFixture()
    const secret = 'ghp_SuperSecretPatToken1234567890abcd'

    const saved = await f.call('/api/space/credentials/github', 'PUT', {
      token: secret,
      accountLabel: 'alice-gh',
      scopes: ['repo', 'read:user'],
    })
    expect(saved.connectionId).toBe('github')
    expect(saved.accountLabel).toBe('alice-gh')
    expect(JSON.stringify(saved)).not.toContain(secret)

    const list = await f.call('/api/space/credentials')
    expect(list).toHaveLength(1)
    expect(JSON.stringify(list)).not.toContain(secret)

    await f.call('/api/space/credentials/github', 'DELETE')
    expect(await f.call('/api/space/credentials')).toEqual([])

    const rule = await f.call('/api/space/governance/rules', 'POST', {
      role: 'dev',
      connectionId: 'github',
      action: 'comment_pr',
      resourceGlob: 'org/repo#*',
      decision: 'allow',
    })
    expect(rule.id).toBeTruthy()
    expect((await f.call('/api/space/governance/rules?active=1'))).toHaveLength(1)
    await f.call(`/api/space/governance/rules/${rule.id}`, 'DELETE')
    expect(await f.call('/api/space/governance/rules?active=1')).toEqual([])

    const budgets = await f.call('/api/space/budgets/scoped')
    expect(Array.isArray(budgets)).toBe(true)

    const bundle = await f.call('/api/space/export', 'POST')
    expect(bundle.manifest.schema).toBe('meshonal.space-pack.v1')
    expect(bundle.contents['meshonal.config.template.json']).toBeTruthy()

    const dryImport = await f.call('/api/space/import', 'POST', {
      bundle,
      dryRun: true,
      strategy: 'skip',
    })
    expect(dryImport.dryRun).toBe(true)
    expect(dryImport.manifest.schema).toBe('meshonal.space-pack.v1')
  })
})
