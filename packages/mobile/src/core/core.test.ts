import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initProject, StewardProposals, StewardStore, type StewardMessage, type StewardStreamEvent, type UserDevice } from '@meshonal/core'
import { createServer, createStewardDeps } from '@meshonal/server'
import { exchangeMobilePairing, MobileHubClient } from './client'
import { isLoopbackHubUrl, normalizeHubUrl, parsePairInput } from './pairing'
import { parseSse } from './sse'
import { agentState, canReadOnly, devicePath, dirMode, dirModes, pickAgent, pickDir, talkBlocker } from './talk'
import { applyStewardEvent, mergeThreadDetail, settleLocalMessage } from './thread-reducer'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

describe('mobile pairing parser', () => {
  it('解析 Deep Link、JSON 和手动 Hub 地址', () => {
    expect(parsePairInput('meshonal://pair?hub=https%3A%2F%2Fhub.example.com&code=mp_123&v=1')).toEqual({
      hubUrl: 'https://hub.example.com',
      code: 'mp_123',
    })
    expect(parsePairInput('{"hub":"http://192.168.1.9:4870/","code":"mp_xyz"}')).toEqual({
      hubUrl: 'http://192.168.1.9:4870',
      code: 'mp_xyz',
    })
    expect(normalizeHubUrl('192.168.1.9:4870/')).toBe('http://192.168.1.9:4870')
    expect(isLoopbackHubUrl('http://127.0.0.1:4870')).toBe(true)
    expect(isLoopbackHubUrl('http://192.168.1.9:4870')).toBe(false)
    expect(() => normalizeHubUrl('javascript:alert(1)')).toThrow()
  })
})

describe('mobile SSE & thread reducer', () => {
  it('正确切分跨块 SSE 帧并归并流式消息与乐观消息', () => {
    const partialLine = parseSse('data: 第一行\r')
    expect(partialLine.data).toEqual([])
    expect(parseSse(partialLine.rest + '\ndata: 第二行\r\n\r\n').data).toEqual(['第一行\n第二行'])
    const p1 = parseSse(': keep-alive\n\ndata: {"type":"delta","messageId":"m2","text":"你"}\n\ndata: {"type":"del')
    expect(p1.data).toEqual(['{"type":"delta","messageId":"m2","text":"你"}'])
    const p2 = parseSse(p1.rest + 'ta","messageId":"m2","text":"好"}\n\n')
    expect(p2.data).toEqual(['{"type":"delta","messageId":"m2","text":"好"}'])

    const local: StewardMessage = { id: 'local-1', threadId: 't1', role: 'user', at: '2026-01-01T00:00:00Z', text: '帮我看下进度' }
    const serverUser: StewardMessage = { id: 'u1', threadId: 't1', role: 'user', at: '2026-01-01T00:00:01Z', text: '帮我看下进度' }
    const reply: StewardMessage = { id: 'm2', threadId: 't1', role: 'steward', at: '2026-01-01T00:00:02Z', text: '', status: 'streaming' }

    let list: StewardMessage[] = [local]
    list = applyStewardEvent(list, { type: 'message', message: serverUser })
    expect(list.map((m) => m.id)).toEqual(['u1'])
    list = settleLocalMessage(list, 'local-1', serverUser)
    expect(list.map((m) => m.id)).toEqual(['u1'])

    list = applyStewardEvent(list, { type: 'message', message: reply })
    list = applyStewardEvent(list, { type: 'thinking', messageId: 'm2', text: '查询空间状态' })
    list = applyStewardEvent(list, { type: 'delta', messageId: 'm2', text: '目前一切正常' })
    list = applyStewardEvent(list, { type: 'done', messageId: 'm2' })
    expect(list[1]!.text).toBe('目前一切正常')
    expect(list[1]!.thinking).toBe('查询空间状态')
    expect(list[1]!.status).toBe('done')

    // 较旧的 streaming 快照不能覆盖已 done 的正文
    const merged = mergeThreadDetail(list, [{ ...reply, text: '目前', status: 'streaming' }])
    expect(merged[1]!.status).toBe('done')
    expect(merged[1]!.text).toBe('目前一切正常')

    // 重连时先回放已落盘的最终消息，之前排队的增量不能再次拼接。
    const settled = applyStewardEvent(list, { type: 'message', message: { ...reply, status: 'done', text: '正常' } })
    expect(applyStewardEvent(settled, { type: 'delta', messageId: 'm2', text: '已重放' })[1]!.text).toBe('正常')
  })
})

describe('mobile talk target selector', () => {
  const mac: UserDevice = {
    id: 'mac-1',
    displayName: 'MacBook Pro',
    platform: 'mac',
    status: 'online',
    agents: [
      { harness: 'claude-code', available: true, state: 'ready', models: ['claude-sonnet-4-5'] },
      { harness: 'codex', available: false, state: 'needs_login' },
      { harness: 'antigravity', available: true, state: 'ready' },
    ],
    dirs: [
      { id: 'd1', label: '~/work/app', git: true },
      { id: 'd2', label: '~/notes', git: false },
    ],
  }

  it('选择设备、Agent、目录与只读/worktree 互斥规则', () => {
    const r1 = pickAgent(mac, 'claude-code')
    expect(r1).toEqual({ device: 'mac-1', harness: 'claude-code', dir: 'd1' })
    expect(canReadOnly('claude-code')).toBe(true)
    expect(canReadOnly('claude-code.max')).toBe(true)
    expect(canReadOnly('claude-code.pro')).toBe(true)
    expect(canReadOnly('claude-code..other')).toBe(false)
    expect(canReadOnly('antigravity')).toBe(false)
    expect(dirModes(mac.dirs![0]!, 'claude-code')).toEqual(['dir', 'worktree', 'read'])
    expect(dirModes(mac.dirs![1]!, 'claude-code')).toEqual(['dir', 'read'])

    const rRead = pickDir(r1, mac.dirs![0]!, 'read')
    expect(dirMode(rRead)).toBe('read')
    expect(rRead.workspace).toBeUndefined()

    // 同设备换到不支持只读的 Agent 时自动退回直接改
    const rAg = pickAgent(mac, 'antigravity', rRead)
    expect(rAg.readOnly).toBeUndefined()
    expect(rAg.dir).toBe('d1')
    expect(devicePath(rAg, [mac])).toBe('MacBook Pro › Antigravity › app')

    // 未登录 Agent 给出清晰阻塞说明
    const rCodex = pickAgent(mac, 'codex')
    expect(agentState(mac, mac.agents![1]!).ok).toBe(false)
    expect(talkBlocker(rCodex, [mac])).toContain('未登录')
  })
})

describe('mobile client ↔ real Meshonal server E2E', () => {
  it('完成扫码、管家流式对话、提案批准/撤销/拒绝、设备列表和退出', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-mobile-e2e-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await initProject(dir, { name: 'MobileE2E' })
    const server = await createServer({ projectDir: dir, port: 0 })
    cleanups.push(() => server.close())

    const pairRes = await fetch(`${server.url}/api/mobile/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hubUrl: server.url }),
    })
    const pair = await pairRes.json() as { qrUri: string }
    const parsed = parsePairInput(pair.qrUri)!
    expect(parsed).toBeDefined()

    const exchanged = await exchangeMobilePairing({
      hubUrl: parsed.hubUrl,
      code: parsed.code,
      deviceName: 'E2E iPhone',
      platform: 'ios',
    })

    const client = new MobileHubClient({ hubUrl: parsed.hubUrl, token: exchanged.token })
    const ident = await client.identity()
    expect(ident.mobile).toBe(true)
    expect(await client.devices()).toEqual([])

    const created = await client.createThread({ text: '项目现在有什么风险？' })
    expect(created.thread.id).toBeTruthy()

    const received: StewardStreamEvent[] = []
    let msgs: StewardMessage[] = [created.message]
    const closeStream = client.subscribeThread(
      created.thread.id,
      (ev) => {
        received.push(ev)
        msgs = applyStewardEvent(msgs, ev)
      },
      undefined,
      true,
    )
    cleanups.push(async () => closeStream())

    await vi.waitFor(
      () => {
        expect(msgs.some((m) => m.role === 'steward' && m.status === 'done')).toBe(true)
      },
      { timeout: 6_000 },
    )
    closeStream()

    const detail = await client.thread(created.thread.id)
    expect(detail.messages.length).toBeGreaterThanOrEqual(2)

    const deps = createStewardDeps({ projectDir: dir }, ident.id!)
    const store = new StewardStore(deps.dataDir(ident.id!))
    const proposals = new StewardProposals(deps, store, ident.id!)
    const proposal = await proposals.create(created.thread.id, '保存联调备注', '手机审批验收', [
      { kind: 'file', path: 'profile.md', content: 'Mobile QA' },
    ])
    expect((await client.thread(created.thread.id)).proposals).toEqual(expect.arrayContaining([expect.objectContaining({ id: proposal.id })]))
    expect(await client.approveProposal(proposal.id, { hash: proposal.hash })).toMatchObject({ status: 'applied' })
    expect(await client.undoProposal(proposal.id)).toMatchObject({ status: 'reverted' })
    const rejected = await proposals.create(created.thread.id, '另一条备注', '手机拒绝验收', [
      { kind: 'file', path: 'profile.md', content: 'Rejected QA' },
    ])
    expect(await client.rejectProposal(rejected.id, '验收拒绝')).toMatchObject({ status: 'rejected' })

    const sessions = await client.mobileSessions()
    expect(sessions.some((s) => s.id === exchanged.session.id && s.current)).toBe(true)
    await client.logout()
  })
})
