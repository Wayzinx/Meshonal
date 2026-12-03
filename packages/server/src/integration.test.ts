import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createEngine, FsEventStore, initProject, LeadTurnError, type RunState, type WorkflowDocument } from '@meshonal/core'
import { createServer, type RunningServer } from './index.js'

const roots: string[] = []
const servers: RunningServer[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-server-m2b-')); roots.push(root)
  const stores = await initProject(root)
  await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir')
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  await writeFile(join(stores.paths.workflows, 'test.workflow.ts'), `import { defineWorkflow, script } from '@meshonal/core'\nexport default defineWorkflow({ id: 'test', title: '初始', version: '1', stages: [], nodes: [script({ id: 'work', title: '工作', run: async () => {} })] })\n`)
  const req = await stores.workspaces.createRequirement({ title: '测试群聊', owner: 'alice' })
  return { root, stores, req }
}
async function start(options: Parameters<typeof createServer>[0]) { const server = await createServer({ ...options, port: 0 }); servers.push(server); return server }
async function request(server: RunningServer, path: string, method = 'GET', value?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(server.url + path, { method, body: value === undefined ? undefined : JSON.stringify(value), headers: { 'content-type': 'application/json', ...headers } })
  return { status: res.status, data: await res.json() }
}
async function chunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([reader.read().then(({ value }) => new TextDecoder().decode(value)), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('SSE 超时')), 6000) })]) }
  finally { clearTimeout(timer) }
}

it('仓库 PATCH 的 null 删除可选字段，省略字段保留，必填字段仍校验', async () => {
  const { root } = await fixture()
  const server = await start({ projectDir: root })
  const binding = { id: 'app', path: 'app', defaultBranch: 'main', url: 'https://example.com/app.git', purpose: 'app', description: '应用', bootstrap: 'npm test', share: ['node_modules'], reason: '绑定' }
  expect((await request(server, '/api/space/repos', 'POST', binding)).status).toBe(200)
  const patch = '/api/space/repos/app'
  expect((await request(server, patch, 'PATCH', { bootstrap: null, reason: '清空引导' })).status).toBe(200)
  let saved = JSON.parse(await readFile(join(root, 'meshonal.config.json'), 'utf8')).repos[0]
  expect(saved).not.toHaveProperty('bootstrap')
  expect(saved).toMatchObject({ url: binding.url, purpose: 'app', description: '应用', share: ['node_modules'] })
  expect((await request(server, patch, 'PATCH', { url: null, purpose: null, description: null, share: null, reason: '清空可选字段' })).status).toBe(200)
  saved = JSON.parse(await readFile(join(root, 'meshonal.config.json'), 'utf8')).repos[0]
  expect(saved).toEqual({ id: 'app', path: 'app', defaultBranch: 'main' })
  expect((await request(server, '/api/space')).data.repos[0]).toMatchObject(saved)
  expect((await request(server, patch, 'PATCH', { path: null, reason: '必填字段' })).status).toBe(400)
  expect((await request(server, patch, 'PATCH', { bootstrap: '', reason: '空字符串' })).status).toBe(400)
  expect(JSON.parse(await readFile(join(root, 'meshonal.config.json'), 'utf8')).repos[0]).toEqual(saved)
})

it('空间资产读写、成员、仓库同步必须带原因，并复用 EventStore 验证空间哈希链', async () => {
  const { root, stores } = await fixture()
  const server = await start({ projectDir: root })
  expect((await request(server, '/api/spaces')).data).toHaveLength(1)
  expect((await request(server, '/api/space')).data.workflows[0].id).toBe('test')
  expect((await request(server, '/api/space/members', 'PUT', { members: [] })).status).toBe(400)
  expect((await request(server, '/api/space/members', 'PUT', [{ id: 'bob', name: 'Bob', role: 'maintainer' }, { id: 'alice', name: 'Alice', role: 'owner' }], { 'x-meshonal-reason': 'team update', 'x-meshonal-user': 'alice' })).data.members[0].id).toBe('bob')
  expect((await request(server, '/api/space/members', 'PUT', { members: [{ id: 'a', name: 'A', role: 'root' }], reason: '错误成员' })).status).toBe(400)
  for (const kind of ['skill', 'agent']) {
    const path = `/api/space/files?kind=${kind}&name=demo`
    expect((await request(server, path)).status).toBe(404)
    expect((await request(server, path, 'PUT', { content: 'body' })).status).toBe(400)
    const content = kind === 'skill' ? '---\nname: demo\ndescription: 示例\n---\n技能' : '---\nharness: mock\n---\n角色'
    expect((await request(server, path, 'PUT', { content, reason: '增加资产' }, { 'x-meshonal-user': 'alice' })).data.content).toBe(content)
    expect((await request(server, path)).data.content).toBe(content)
  }
  expect((await request(server, '/api/space')).data.skills[0].name).toBe('demo')
  expect((await request(server, '/api/space')).data.agents[0].role).toBe('demo')
  expect((await request(server, '/api/space/files?kind=agent&name=../escape')).status).toBe(400)
  const outside = join(root, 'outside'); await mkdir(outside)
  await symlink(outside, join(stores.paths.skills, 'linked'), 'dir')
  expect((await request(server, '/api/space/files?kind=skill&name=linked', 'PUT', { content: 'escape', reason: '测试' })).status).toBe(400)
  const repo = join(root, 'app'); await mkdir(repo)
  for (const args of [['init', '-b', 'main'], ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'base']]) execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  const input = { id: 'app', path: 'app', defaultBranch: 'main', reason: '绑定代码库' }
  expect((await request(server, '/api/space/repos', 'POST', input)).data.repos[0].status).toBe('ready')
  expect((await request(server, '/api/space/repos', 'POST', input)).status).toBe(409)
  expect((await request(server, '/api/space/repos/app/sync', 'POST', {})).status).toBe(400)
  expect((await request(server, '/api/space/repos/app/sync', 'POST', { reason: '同步' })).data.head).toMatch(/^[a-f0-9]{40}$/)
  expect((await request(server, '/api/space/repos/missing/sync', 'POST', { reason: '同步' })).status).toBe(404)
  const scratch = join(root, 'audit-copy/runs/space'); await mkdir(scratch, { recursive: true })
  await copyFile(join(stores.meshonalDir, 'space-events.jsonl'), join(scratch, 'events.jsonl'))
  const events = new FsEventStore(join(root, 'audit-copy'))
  expect(await events.verify('space')).toEqual({ ok: true })
  const log = await events.read('space')
  expect(log).toHaveLength(5)
  expect(log[0]!.actor).toEqual({ type: 'human', id: 'alice' })
  expect(JSON.parse((log[0]!.data as { message: string }).message).reason).toBe('team update')
})

it('workflow 的全部读写、冲突、布局、修订、回滚与 SSE 路由保留作者', async () => {
  const { root } = await fixture(); const server = await start({ projectDir: root })
  const first = (await request(server, '/api/workflows/test')).data as WorkflowDocument
  expect(first.diagnostics).toEqual([])
  const abort = new AbortController()
  const stream = await fetch(server.url + '/api/workflows/test/stream', { signal: abort.signal })
  const reader = stream.body!.getReader()
  const pending = chunk(reader)
  const second = await request(server, '/api/workflows/test', 'PATCH', { baseRev: first.rev, edits: [{ op: 'setMeta', key: 'title', value: '改名' }], reason: '调整标题' }, { 'x-meshonal-user': 'editor' })
  expect(second.status).toBe(200)
  expect(JSON.parse((await pending).split('data: ')[1]!.trim()).revision.author).toEqual({ type: 'human', id: 'editor' })
  abort.abort()
  const conflict = await request(server, '/api/workflows/test', 'PATCH', { baseRev: first.rev, edits: [{ op: 'setMeta', key: 'title', value: '并发标题' }] })
  expect(conflict.status).toBe(409); expect(conflict.data.error).toBe('conflict')
  expect((await request(server, '/api/workflows/test/layout', 'PUT', { nodes: { work: { x: 12, y: 34 } }, viewport: { x: 1, y: 2, zoom: 1 } })).status).toBe(200)
  expect((await request(server, '/api/workflows/test')).data.layout.nodes.work.x).toBe(12)
  expect((await request(server, '/api/workflows/test/layout', 'PUT', { nodes: { work: { x: 'bad', y: 2 } } })).status).toBe(400)
  const source = second.data.source.replace("title: '工作'", "title: '新工作'")
  const replaced = await request(server, '/api/workflows/test/source', 'PUT', { baseRev: second.data.rev, source, reason: '改源码' })
  expect(replaced.status).toBe(200)
  const revisions = (await request(server, '/api/workflows/test/revisions')).data
  expect(revisions).toHaveLength(3)
  expect(revisions.at(-1).author.id).toBe('web')
  const revision = (await request(server, `/api/workflows/test/revisions/${replaced.data.rev}`)).data
  expect(revision.diff).toContain('新工作')
  expect((await request(server, '/api/workflows/test/rollback', 'POST', { rev: first.rev, reason: '恢复初始' })).data.source).toBe(first.source)
  expect((await request(server, '/api/workflows/test', 'PATCH', { baseRev: first.rev, edits: [{ op: 'setNeeds', id: 'work', needs: ['missing'] }] })).status).toBe(400)
  expect((await request(server, '/api/workflows/missing')).status).toBe(404)
}, 20000)

it('群聊成员、消息回放和实时 SSE，@lead 只调用注入点且失败可回读', async () => {
  const { root, stores, req } = await fixture()
  const mentions: string[] = []
  const server = await start({ projectDir: root, onLeadMention: async (id, message) => { mentions.push(`${id}:${message.text}`); if (message.text.includes('fail')) throw new Error('回调失败') } })
  const base = `/api/requirements/${req.id}`
  expect((await request(server, base + '/room')).data.members.some((member: { id: string }) => member.id === 'lead')).toBe(true)
  expect((await request(server, base + '/room/members', 'POST', [{ id: 'bob', kind: 'human', name: 'Bob' }])).data.members.some((member: { id: string }) => member.id === 'bob')).toBe(true)
  const msg = await request(server, base + '/chat', 'POST', { text: '@lead 状态如何' }, { 'x-meshonal-user': 'alice' })
  expect(msg.data.mentions).toEqual(['lead'])
  const abort = new AbortController()
  const res = await fetch(server.url + base + '/chat/stream', { signal: abort.signal, headers: { 'last-event-id': String(msg.data.seq - 1) } })
  const reader = res.body!.getReader(); expect(await chunk(reader)).toContain(msg.data.id)
  const live = chunk(reader)
  const next = await request(server, base + '/chat', 'POST', { text: '收到', replyTo: msg.data.id })
  expect(await live).toContain(next.data.id)
  abort.abort()
  expect((await request(server, base + `/chat?after=${msg.data.seq}&limit=1`)).data[0].id).toBe(next.data.id)
  await request(server, base + '/chat', 'POST', { text: 'fail', mentions: ['lead'] })
  for (let i = 0; i < 30 && !(await stores.chat.list(req.id)).some((message) => message.text.includes('Lead 回调失败')); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  expect(mentions).toEqual([`${req.id}:@lead 状态如何`, `${req.id}:fail`])
  expect((await stores.chat.list(req.id)).at(-1)?.text).toContain('Lead 回调失败')
  expect((await request(server, base + '/chat', 'POST', { text: ' ', mentions: [] })).status).toBe(400)
  expect((await request(server, base + '/chat?after=bad')).status).toBe(400)
  expect((await request(server, '/api/requirements/missing/chat')).status).toBe(404)
  // 只有 id 的真人成员（建群时 name 填的是 id）读取时按空间成员表补显示名
  await request(server, base + '/room/members', 'POST', [{ id: 'carol', kind: 'human', name: 'carol' }])
  expect((await request(server, '/api/space/members', 'PUT', [{ id: 'carol', name: '卡罗尔', role: 'owner' }], { 'x-meshonal-reason': 'add member name' })).status).toBe(200)
  expect((await request(server, base + '/room', 'GET', undefined, { 'x-meshonal-user': 'carol' })).data.members.find((member: { id: string }) => member.id === 'carol').name).toBe('卡罗尔')
})

it('Lead 已报告回合失败时不再追加重复回调错误，未报告的错误保留兜底', async () => {
  const { root, stores, req } = await fixture()
  const mentions: string[] = []
  const server = await start({ projectDir: root, onLeadMention: async (id, message) => {
    mentions.push(`${id}:${message.text}`)
    if (message.text === 'reported') throw new LeadTurnError('Lead 回合失败：登录或认证失败')
    throw new Error('回调失败')
  } })
  const base = `/api/requirements/${req.id}`
  await request(server, base + '/chat', 'POST', { text: 'reported', mentions: ['lead'] })
  await request(server, base + '/chat', 'POST', { text: 'unreported', mentions: ['lead'] })
  for (let i = 0; i < 30 && mentions.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  for (let i = 0; i < 30 && !(await stores.chat.list(req.id)).some((message) => message.text.startsWith('Lead 回调失败')); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  await new Promise((resolve) => setTimeout(resolve, 30))
  const messages = await stores.chat.list(req.id)
  expect(messages.filter((message) => message.text.startsWith('Lead 回调失败')).map((message) => message.text)).toEqual(['Lead 回调失败：回调失败'])
  expect(messages.some((message) => message.text.includes('登录或认证失败'))).toBe(false)
})

it('评审列表和 NodeDetail.review 返回实际轮次；临时任务摘要从群消息找来源', async () => {
  const { root, stores, req } = await fixture()
  const state = await createEngine({ stores, profiles: { author: { role: 'author', title: '作者', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'mock' } }, reviewer: { role: 'reviewer', title: '评审', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'mock' } } },
    knowledge: [], harnesses: { mock: { id: 'mock', displayName: 'mock', available: async () => ({ ok: true }), capabilities: { structuredOutput: true }, run: async () => ({ ok: true, finalText: '', structured: { verdict: 'approve', summary: '通过', issues: [] } }) } } }, { autoApprove: true }).start({ requirementId: req.id,
    workflow: { id: 'task:reviewer', title: '临时评审', version: '1', stages: [], nodes: [
      { id: 'write', kind: 'script', title: '产出', outputs: [{ path: 'spec.md', kind: 'spec' }], run: async (ctx) => { await writeFile(join(ctx.workspaceDir, 'spec.md'), 'AC-1') } },
      { id: 'review', kind: 'review', title: '评审', needs: ['write'], target: ['spec.md'], author: { role: 'author' }, reviewers: [{ role: 'reviewer' }], maxRounds: 1, onExhausted: 'fail' },
    ] } })
  const trigger = await stores.chat.post(req.id, { author: { type: 'human', id: 'alice' }, kind: 'text', text: '请评审' })
  await stores.chat.post(req.id, { author: { type: 'agent', role: 'lead', harness: 'mock' }, kind: 'task', text: '临时评审', replyTo: trigger.id, refs: { taskRunId: state.runId } })
  const server = await start({ projectDir: root })
  const reviews = (await request(server, `/api/requirements/${req.id}/reviews`)).data
  expect(reviews[0]).toMatchObject({ status: 'passed', round: 1 })
  const node = (await request(server, `/api/runs/${state.runId}/nodes/review`)).data
  expect(node.review.rounds[0].records[0].verdict).toBe('approve')
  const summary = (await request(server, '/api/runs')).data[0]
  expect(summary.kind).toBe('task'); expect(summary.origin).toMatchObject({ kind: 'chat', messageId: trigger.id, by: trigger.author })
})

it('多空间前缀隔离数据、回调与默认空间，并拒绝重复空间 ID', async () => {
  const a = await fixture(); const b = await fixture()
  const parent = await mkdtemp(join(tmpdir(), 'meshonal-spaces-')); roots.push(parent)
  const { cp } = await import('node:fs/promises')
  for (const [name, fixture] of [['hello-delivery', a], ['standard-delivery', b]] as const) await cp(fixture.root, join(parent, name), { recursive: true, filter: (file) => !file.endsWith('node_modules') })
  const calls: string[] = []
  const server = await start({ spacesDir: parent, onSpaceLeadMention: (dir) => { calls.push(dir) } })
  expect((await request(server, '/api/spaces')).data.map((space: { id: string }) => space.id)).toEqual(['hello-delivery', 'standard-delivery'])
  const msg = await request(server, `/api/s/standard-delivery/requirements/${b.req.id}/chat`, 'POST', { text: '@lead hi' })
  expect(msg.status).toBe(200)
  expect((await request(server, `/api/requirements/${a.req.id}/chat`)).data.some((message: { text: string }) => message.text === '@lead hi')).toBe(false)
  expect((await request(server, `/api/s/standard-delivery/requirements/${b.req.id}/chat`)).data.at(-1).id).toBe(msg.data.id)
  expect(calls).toEqual([join(parent, 'standard-delivery')])
  expect((await request(server, '/api/s/missing/space')).status).toBe(404)
  for (const name of ['hello-delivery', 'standard-delivery']) {
    const file = join(parent, name, 'meshonal.config.json')
    const config = JSON.parse(await readFile(file, 'utf8')); config.space = { id: 'duplicate' }; await writeFile(file, JSON.stringify(config))
  }
  const duplicateServer = await createServer({ spacesDir: parent, port: 0 })
  try {
    const response = await fetch(`${duplicateServer.url}/api/spaces`)
    expect(response.status).toBe(200)
    expect(await response.json()).toHaveLength(1)
  } finally { await duplicateServer.close() }
})
