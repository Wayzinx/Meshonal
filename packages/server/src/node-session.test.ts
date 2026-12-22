import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agent, createEngine, initProject, script, type HarnessAdapter, type HarnessRequest, type NodeSessionTurn } from '@meshonal/core'
import { createServer } from './index.js'
import { nodeLabSource } from '@meshonal/core'

it('节点会话：跨存储实例投递、原 session 多轮纠偏、交还前不启动下游', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-node-session-'))
  const stores = await initProject(root)
  await writeFile(join(root, 'meshonal.config.json'), JSON.stringify({ ...stores.config, members: [
    { id: 'dev', name: 'Dev', role: 'member' }, { id: 'reader', name: 'Reader', role: 'viewer' },
  ] }))
  const requirementId = (await stores.workspaces.createRequirement({ title: '修正输入版本' })).id
  const server = await createServer({ projectDir: root, port: 0 })
  const calls: HarnessRequest[] = []
  let firstDone!: () => void
  const barrier = new Promise<void>(resolve => { firstDone = resolve })
  const harness: HarnessAdapter = { id: 'fixture', displayName: '测试执行者', capabilities: { resume: true, structuredOutput: true }, available: async () => ({ ok: true }),
    async run(req, emit) {
      calls.push(req)
      emit({ type: 'started', sessionId: 'original-session' })
      if (calls.length === 1) await barrier
      return { ok: true, sessionId: 'original-session', finalText: JSON.stringify({ version: calls.length }) }
    } }
  const engine = createEngine({ stores, harnesses: { fixture: harness }, knowledge: [], profiles: {
    dev: { role: 'dev', title: 'Dev', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'fixture' } },
  } })
  let downstream: unknown
  const execution = engine.start({ requirementId, workflow: { id: 'deliver', title: '交付', version: '1', stages: [], nodes: [
    agent({ id: 'draft', role: 'dev', title: '起草', prompt: '核对版本', resultSchema: { type: 'object', required: ['version'], properties: { version: { type: 'integer' } } } }),
    script({ id: 'report', title: '收集', needs: ['draft'], run(ctx) { downstream = ctx.resultOf('draft'); return {} } }),
  ] } })
  let runId: string | undefined
  try {
    await vi.waitFor(() => expect(calls.length).toBe(1))
    runId = calls[0]!.env!.MESHONAL_RUN_ID!
    const url = `${server.url}/api/runs/${runId}/nodes/draft/session`
    const view = () => fetch(url, { headers: { 'x-meshonal-user': 'dev' } }).then(r => r.json()) as Promise<NodeSessionTurn | null>
    const post = (input: object, by = 'dev') => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-meshonal-user': by }, body: JSON.stringify(input) })
    const waiting = async () => { await vi.waitFor(async () => expect((await view())?.waitingUntil).toBeTypeOf('number')); return (await view())! }
    await vi.waitFor(async () => expect((await view())?.sessionId).toBe('original-session'))
    const { token } = (await view())!
    const msg = { token, text: '改用 v2；sk-testsecret777', waitForReply: true }
    expect((await post(msg, 'reader')).status).toBe(403)
    expect((await post({ ...msg, text: ' ' })).status).toBe(400)
    expect((await post({ ...msg, token: '上一轮' })).status).toBe(409)
    expect((await post({ token, release: true })).status).toBe(409)
    expect((await Promise.all([post(msg), post(msg)])).map(r => r.status).sort()).toEqual([200, 409])
    firstDone()
    const second = await waiting()
    expect(calls[1]).toMatchObject({ sessionId: 'original-session', cwd: root, tools: calls[0]!.tools, resultSchema: calls[0]!.resultSchema })
    expect(calls[1]!.prompt).toContain('改用 v2；[REDACTED]')
    expect(downstream).toBeUndefined()
    expect((await post({ token: second.token, text: '再核对 v3', waitForReply: true })).status).toBe(200)
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    const third = await waiting()
    expect(calls[2]!.sessionId).toBe('original-session')
    expect((await post({ token: third.token, release: true })).status).toBe(200)
    expect((await execution).status).toBe('succeeded')
    expect(downstream).toEqual({ version: 3 })
    expect(await view()).toBeNull()
    expect((await post(msg)).status).toBe(409)
    const events = await stores.events.read(runId, { nodeId: 'draft' })
    expect(events.filter(e => e.type === 'harness.message' && e.actor.type === 'human')).toHaveLength(2)
    expect(JSON.stringify(events)).not.toContain('sk-testsecret777')
    expect(await stores.events.verify(runId)).toEqual({ ok: true })
  } finally {
    firstDone()
    if (runId) await engine.cancel(runId)
    await execution.catch(() => {}); await server.close(); await rm(root, { force: true, recursive: true })
  }
}, 15_000)

it('节点结束后可打开会话继续对话：支持原生 resume、流式 SSE、停止、上下文回退与原审计链冻结', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-node-followup-'))
  const stores = await initProject(root)
  await writeFile(join(root, 'meshonal.config.json'), JSON.stringify({ ...stores.config, members: [
    { id: 'dev', name: 'Dev', role: 'member' }, { id: 'reader', name: 'Reader', role: 'viewer' },
  ] }))
  const requirementId = (await stores.workspaces.createRequirement({ title: '事后继续对话' })).id
  const calls: HarnessRequest[] = []
  let holdSecondFollowup = false
  const harness: HarnessAdapter = {
    id: 'codex', displayName: 'Codex', capabilities: { resume: true, toolEvents: true, usage: true }, available: async () => ({ ok: true }),
    async run(req, emit) {
      calls.push(req)
      const sid = req.sessionId ?? 'codex-orig-42'
      emit({ type: 'started', sessionId: sid, model: 'gpt-5-codex' })
      if (holdSecondFollowup) {
        emit({ type: 'tool_call', tool: 'read_file', input: '{"path":"README.md"}', phase: 'start', callId: 'c-hold' })
        await new Promise<void>(resolve => {
          if (req.signal?.aborted) { resolve(); return }
          req.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { ok: false, sessionId: sid, finalText: '', error: 'aborted' }
      }
      emit({ type: 'tool_call', tool: 'read_file', input: '{"path":"a.ts"}', phase: 'start', callId: 'c1' })
      emit({ type: 'tool_call', tool: 'read_file', input: '{"path":"a.ts"}', output: 'ok', ok: true, phase: 'end', callId: 'c1' })
      const text = req.sessionId ? `续接回复：${req.prompt}` : `新上下文回复：${req.prompt.slice(-20)}`
      emit({ type: 'message', role: 'assistant', text })
      emit({ type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } })
      return { ok: true, sessionId: sid, finalText: text, usage: { inputTokens: 12, outputTokens: 8 } }
    },
  }
  const profiles = { dev: { role: 'dev', title: 'Dev', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'codex' } } }
  const engine = createEngine({ stores, harnesses: { codex: harness }, knowledge: [], profiles })
  const server = await createServer({
    projectDir: root, port: 0,
    resolveRuntime: fresh => ({ stores: fresh, profiles, harnesses: { codex: harness }, knowledge: [] }),
  })
  try {
    const finished = await engine.start({
      requirementId,
      workflow: { id: 'wf', title: '测试流程', version: '1', stages: [], nodes: [agent({ id: 'impl', role: 'dev', title: '实现', prompt: '完成实现' })] },
    })
    expect(finished.status).toBe('succeeded')
    const runId = finished.runId
    const beforeEvents = (await stores.events.read(runId)).length

    // 1. 运行会话列表能直接看到该节点与原 sessionId
    const listRes = await fetch(`${server.url}/api/runs/${runId}/sessions`, { headers: { 'x-meshonal-user': 'dev' } })
    expect(listRes.status).toBe(200)
    const sessions = await listRes.json() as Array<{ nodeId: string; sessionId?: string; harness?: string }>
    expect(sessions).toEqual([expect.objectContaining({ nodeId: 'impl', harness: 'codex', sessionId: 'codex-orig-42' })])

    // 2. 节点会话详情返回可续聊、原生 resume 与终端接管命令
    const threadUrl = `${server.url}/api/runs/${runId}/nodes/impl/session/thread`
    const followupUrl = `${server.url}/api/runs/${runId}/nodes/impl/session/followup`
    const thread1 = await fetch(threadUrl, { headers: { 'x-meshonal-user': 'dev' } }).then(r => r.json()) as {
      canFollowup: boolean; nativeResume: boolean; resumeCommand?: string; turns: unknown[]
    }
    expect(thread1.canFollowup).toBe(true)
    expect(thread1.nativeResume).toBe(true)
    expect(thread1.resumeCommand).toContain('codex resume')
    expect(thread1.resumeCommand).toContain('codex-orig-42')

    // 3. viewer 无写权限
    const viewerPost = await fetch(followupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'reader' },
      body: JSON.stringify({ text: '我想追问', mode: 'readonly' }),
    })
    expect(viewerPost.status).toBe(403)

    // 4. member 发起只读原生续聊，并验证实际带原 sessionId 且 readOnly=true
    const post1 = await fetch(followupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({ text: '为什么这样设计？sk-secret42', mode: 'readonly' }),
    })
    expect(post1.status).toBe(200)
    await vi.waitFor(async () => {
      const t = await fetch(threadUrl, { headers: { 'x-meshonal-user': 'dev' } }).then(r => r.json()) as { turns: Array<{ status: string; reply: string; tools: unknown[]; userText: string }> }
      expect(t.turns[0]?.status).toBe('done')
      expect(t.turns[0]?.reply).toContain('续接回复：为什么这样设计？[REDACTED]')
      expect(t.turns[0]?.tools).toHaveLength(1)
    })
    expect(calls[1]).toMatchObject({ sessionId: 'codex-orig-42', readOnly: true })

    // 5. freshSession 模式不带旧 sessionId，自动拼装节点上下文继续回答
    const postFresh = await fetch(followupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({ text: '总结要点', mode: 'readonly', freshSession: true }),
    })
    expect(postFresh.status).toBe(200)
    await vi.waitFor(async () => {
      const t = await fetch(threadUrl, { headers: { 'x-meshonal-user': 'dev' } }).then(r => r.json()) as { turns: Array<{ status: string; resumed: boolean }> }
      expect(t.turns[1]?.status).toBe('done')
      expect(t.turns[1]?.resumed).toBe(false)
    })
    expect(calls[2]?.sessionId).toBeUndefined()
    expect(calls[2]?.prompt).toContain('工作流节点「实现」')
    expect(calls[2]?.prompt).toContain('总结要点')
    const lab = await nodeLabSource(stores, { kind: 'node', runId, nodeId: 'impl' })
    const followups = lab.context.steps.filter(s => s.invocationId?.startsWith('ft-'))
    expect(followups).toHaveLength(2)
    expect(followups[0]).toMatchObject({ level: 'agent', warning: expect.stringContaining('增量') })
    expect(lab.context.parts[followups[1]!.messages.at(-1)!]!.value).toMatchObject({ content: calls[2]!.prompt })
    expect(JSON.stringify(lab)).not.toContain('sk-secret42')

    // 6. 进行中的续聊可被停止，且并发重复发送返回 409
    holdSecondFollowup = true
    const postHold = await fetch(followupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({ text: '查个大文件', mode: 'readonly' }),
    })
    expect(postHold.status).toBe(200)
    const { turn: heldTurn } = await postHold.json() as { turn: { id: string } }
    const conflict = await fetch(followupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({ text: '并发消息', mode: 'readonly' }),
    })
    expect(conflict.status).toBe(409)
    const stopRes = await fetch(`${followupUrl}/${heldTurn.id}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({}),
    })
    expect(stopRes.status).toBe(200)
    await vi.waitFor(async () => {
      const t = await fetch(threadUrl, { headers: { 'x-meshonal-user': 'dev' } }).then(r => r.json()) as { turns: Array<{ id: string; status: string }> }
      expect(t.turns.find(x => x.id === heldTurn.id)?.status).toBe('stopped')
    })

    // 7. 同一底层 Trace 支持 human / ai / otel 三种投影格式，非法格式返回 400
    const aiTraceRes = await fetch(`${server.url}/api/runs/${runId}/trace?format=ai&nodeId=impl`, { headers: { 'x-meshonal-user': 'dev' } })
    expect(aiTraceRes.status).toBe(200)
    const aiTrace = await aiTraceRes.json() as { schema: string; focusNodeId: string; markdown: string; nodes: unknown[] }
    expect(aiTrace.schema).toBe('meshonal.ai-trace.v1')
    expect(aiTrace.focusNodeId).toBe('impl')
    expect(aiTrace.nodes).toHaveLength(1)
    expect(aiTrace.markdown).toContain('实现')

    const otelRes = await fetch(`${server.url}/api/runs/${runId}/trace?format=otel`, { headers: { 'x-meshonal-user': 'dev' } })
    expect(otelRes.status).toBe(200)
    const otel = await otelRes.json() as { traceId: string; spans: Array<{ kind: string }> }
    expect(otel.traceId).toBeTruthy()
    expect(otel.spans.some(s => s.kind === 'node')).toBe(true)

    const badFmt = await fetch(`${server.url}/api/runs/${runId}/trace?format=unknown`, { headers: { 'x-meshonal-user': 'dev' } })
    expect(badFmt.status).toBe(400)

    // 8. 原运行事件与哈希链丝毫未动
    expect((await stores.events.read(runId)).length).toBe(beforeEvents)
    expect(await stores.events.verify(runId)).toEqual({ ok: true })
  } finally {
    await server.close()
    await rm(root, { force: true, recursive: true })
  }
}, 15_000)

it('节点续聊支持上传图片附件：魔数校验、落盘回读、向执行器透传路径且不改动原运行审计链', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-node-followup-img-'))
  const stores = await initProject(root)
  await writeFile(join(root, 'meshonal.config.json'), JSON.stringify({
    ...stores.config,
    members: [{ id: 'dev', name: 'Dev', role: 'member' }],
  }))
  const requirementId = (await stores.workspaces.createRequirement({ title: '图片续聊' })).id
  const calls: HarnessRequest[] = []
  const harness: HarnessAdapter = {
    id: 'codex', displayName: 'Codex', capabilities: { resume: true }, available: async () => ({ ok: true }),
    async run(req, emit) {
      calls.push(req)
      const sid = req.sessionId ?? 'codex-img-1'
      emit({ type: 'started', sessionId: sid })
      const text = `收到 ${req.images?.length ?? 0} 张图`
      emit({ type: 'message', role: 'assistant', text })
      return { ok: true, sessionId: sid, finalText: text }
    },
  }
  const profiles = { dev: { role: 'dev', title: 'Dev', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'codex' } } }
  const engine = createEngine({ stores, harnesses: { codex: harness }, knowledge: [], profiles })
  const server = await createServer({
    projectDir: root, port: 0,
    resolveRuntime: fresh => ({ stores: fresh, profiles, harnesses: { codex: harness }, knowledge: [] }),
  })
  // 1x1 透明 PNG
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  )
  try {
    const finished = await engine.start({
      requirementId,
      workflow: { id: 'wf', title: '图片测试', version: '1', stages: [], nodes: [agent({ id: 'impl', role: 'dev', title: '实现', prompt: '完成实现' })] },
    })
    const runId = finished.runId
    const beforeEvents = (await stores.events.read(runId)).length
    const followupUrl = `${server.url}/api/runs/${runId}/nodes/impl/session/followup`
    const threadUrl = `${server.url}/api/runs/${runId}/nodes/impl/session/thread`

    // 伪造 PNG 魔数必须返回 400
    const badRes = await fetch(followupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({
        text: '看图',
        images: [{ name: 'fake.png', mediaType: 'image/png', dataBase64: Buffer.from('not-a-png').toString('base64') }],
      }),
    })
    expect(badRes.status).toBe(400)

    // 纯图片无文字也允许发送
    const okRes = await fetch(followupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-meshonal-user': 'dev' },
      body: JSON.stringify({
        text: '',
        mode: 'readonly',
        images: [{ name: 'bug-screen.png', mediaType: 'image/png', dataBase64: pngBytes.toString('base64') }],
      }),
    })
    expect(okRes.status).toBe(200)
    const { turn } = await okRes.json() as { turn: { id: string; userText: string; images?: Array<{ id: string; name: string; mediaType: string; size: number }> } }
    expect(turn.userText).toContain('请查看附带的图片')
    expect(turn.images).toHaveLength(1)
    expect(turn.images![0]).toMatchObject({ id: 'img-1', name: 'bug-screen.png', mediaType: 'image/png', size: pngBytes.length })

    await vi.waitFor(async () => {
      const t = await fetch(threadUrl, { headers: { 'x-meshonal-user': 'dev' } }).then(r => r.json()) as { turns: Array<{ status: string; reply: string }> }
      expect(t.turns[0]?.status).toBe('done')
      expect(t.turns[0]?.reply).toBe('收到 1 张图')
    })

    expect(calls[1]?.images).toHaveLength(1)
    expect(calls[1]?.images?.[0]?.path).toContain('node-followups/attachments/')
    expect(calls[1]?.prompt).toContain(calls[1]!.images![0]!.path)
    const lab = await nodeLabSource(stores, { kind: 'node', runId, nodeId: 'impl' })
    expect(lab.context.steps.find(s => s.invocationId === turn.id)).toMatchObject({ incomplete: true, warning: expect.stringContaining('图片') })

    // 图片读取接口返回原始字节与正确 content-type
    const imgRes = await fetch(`${followupUrl}/${turn.id}/images/img-1`, { headers: { 'x-meshonal-user': 'dev' } })
    expect(imgRes.status).toBe(200)
    expect(imgRes.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await imgRes.arrayBuffer())).toEqual(pngBytes)

    // 原运行审计哈希链完全冻结
    expect(await stores.events.read(runId)).toHaveLength(beforeEvents)
    expect(await stores.events.verify(runId)).toEqual({ ok: true })
  } finally {
    await server.close()
    await rm(root, { force: true, recursive: true })
  }
}, 15_000)
