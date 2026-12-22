import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StewardMessage, UserDevice } from '@meshonal/core'
import { continuationBlocker, continuationTarget, handoffContext, MAX_HANDOFF, mergeHandoffs, readHandoffs, saveHandoff, spaceRequest } from './handoff'
import { fileProblem, MAX_INPUT_BYTES, readInputs } from './handoff-files'
import { replyText } from './handoff-text'

const msg = (role: StewardMessage['role'], id: string, patch?: Partial<StewardMessage>): StewardMessage =>
  ({ threadId: 'one', role, id, text: id, at: '2026-12-01T00:00:00Z', ...patch })
const qa = (n: number) => [msg('user', 'q' + n), msg('steward', 'a' + n)]
const devices: UserDevice[] = [{
  id: 'mac', platform: 'mac', displayName: 'Mac', status: 'online',
  dirs: [{ id: 'src', label: '~/src', git: true }, { id: 'notes', label: '~/notes' }],
  agents: [{ harness: 'codex', state: 'ready', available: true }, { harness: 'pi', state: 'needs_login', available: false }],
}]
const rt = { device: 'mac', dir: 'src', harness: 'codex' }

describe('个人会话换环境', () => {
  it('只带选中的一轮或之前三轮，不引用后续消息', () => {
    const m = [1, 2, 3, 4, 5].flatMap(qa)
    expect(handoffContext(m, m[7]!, 'reply').text).toBe('a4')
    expect(handoffContext(m, m[7]!, 'turn').text).toBe('我的问题\nq4\n\n之前的回复\na4')
    const recent = handoffContext(m, m[7]!, 'recent').text
    expect(recent.match(/[qa]\d/g)).toEqual(['q2', 'a2', 'q3', 'a3', 'q4', 'a4'])
    expect(handoffContext(m, msg('steward', 'missing'), 'turn').text).toBe('')
  })
  it('跳过中断回复、思考和元数据，遇到系统消息或其他会话停止', () => {
    const stopped = msg('steward', '敏感信息', { status: 'stopped', error: '报错' })
    const question = msg('user', '查进度', { thinking: '思考', context: [{ type: 'file', id: '/private' }] })
    for (const sep of [msg('system', '已执行'), msg('user', '隔离', { threadId: 'two' })]) {
      expect(handoffContext([...qa(1), sep, question, stopped], stopped, 'recent').text).toBe('我的问题\n查进度')
    }
  })
  it('将可见进度和表格转为文字，不带原始引用或隐藏列', () => {
    const m = msg('steward', '结果', { blocks: [
      { type: 'stats', title: '进度', items: [{ label: '交付', value: 2, ref: { type: 'space', id: '不公开' } }] },
      { type: 'table', columns: [{ key: 'title', label: '标题' }], rows: [{ title: '问候语', private: '隐藏' }] },
      { type: 'lanes', rows: [{ title: '示例', stages: [{ label: '单测', status: 'done' }] }] },
    ] })
    expect(replyText(m)).toBe('结果\n\n进度\n交付 2\n\n标题\n问候语\n\n示例 · 单测（完成）')
  })
  it('长记录提示截断，保留末尾且不切开 emoji', () => {
    const m = msg('steward', 'long', { text: '🙂'.repeat(MAX_HANDOFF) + '结论' })
    const r = handoffContext([m], m, 'reply')
    expect(r.trimmed).toBe(true)
    expect(r.text.length).toBeLessThanOrEqual(MAX_HANDOFF)
    expect(r.text).toMatch(/已截短）\n🙂.*结论$/u)
  })
  it('切换设备时优先只读，同一目标可手动换工作区', () => {
    expect(continuationTarget(rt, { ...rt, device: 'other' })).toEqual({ ...rt, readOnly: true })
    expect(continuationTarget({ ...rt, workspace: 'worktree' }, rt)).toEqual({ ...rt, workspace: 'worktree' })
    expect(continuationTarget(undefined, rt)).toBeUndefined()
    expect(continuationBlocker(undefined, null)).toBeUndefined()
    expect(continuationBlocker(rt, devices)).toBeUndefined()
    expect(continuationBlocker(rt, [])).toContain('移除')
    expect(continuationBlocker(rt, [{ ...devices[0]!, status: 'offline' }])).toContain('离线')
    expect(continuationBlocker({ ...rt, harness: 'pi' }, devices)).toContain('未登录')
    expect(continuationBlocker({ ...rt, dir: 'gone' }, devices)).toContain('原目录')
    expect(continuationBlocker({ ...rt, dir: 'notes', workspace: 'worktree' }, devices)).toContain('Git')
  })
})

describe('从个人提交给团队', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('默认建草稿，主动选择后才启动指定流程', () => {
    const draft = spaceRequest(' 需求 ', '正文 ', ' ')
    expect(draft).toEqual({ title: '需求', description: '正文', start: false, reason: '从个人会话提交' })
    expect(spaceRequest('需求', '正文', '检查登录', 'quick')).toEqual({
      ...draft, start: true, workflowId: 'quick', description: '正文\n\n## 验收标准\n\n检查登录', budget: {},
    })
  })
  it('回链只保留 ID，存储被禁用或损坏时不影响交接', () => {
    let saved = '{'
    vi.stubGlobal('sessionStorage', { getItem: () => saved, setItem: (_k: string, v: string) => { saved = v } })
    expect(readHandoffs()).toEqual([])
    for (let i = 0; i <= 60; i++) saveHandoff({ from: 'a', message: 'm', to: String(i) })
    expect(readHandoffs()).toHaveLength(50)
    expect(readHandoffs()[0]).toEqual({ from: 'a', message: 'm', to: '60' })
    vi.stubGlobal('sessionStorage', undefined)
    expect(saveHandoff({ from: 'a', message: 'm', space: 's', requirement: 'r' })).toHaveLength(1)
  })
})

describe('交接回链与文件', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('只暂存本人的未同步 ID，服务端确认后不重复显示', () => {
    const rows = new Map<string, string>()
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => rows.get(k), setItem: (k: string, v: string) => rows.set(k, v) })
    const link = { from: 'one', message: 'm', to: 'two' }
    const saved = saveHandoff({ ...link, ...{ prompt: '私密消息' } }, 'alice')
    expect(readHandoffs('bob')).toEqual([])
    expect(readHandoffs('alice')).toEqual([link])
    expect(mergeHandoffs('two', [], saved).pending).toEqual([link])
    expect(mergeHandoffs('two', [link], saved)).toEqual({ links: [link], pending: [] })
    expect(mergeHandoffs('three', [], saved).links).toEqual([])
    expect(saveHandoff(link, 'alice', true)).toEqual([])
    expect(readHandoffs('alice')).toEqual([])
  })
  it('按 UTF-8 字节数累计，超限时在读取前拒绝', async () => {
    const f = new File(['订单'], 'order.txt')
    expect(await readInputs([f], [])).toEqual([{ name: f.name, content: '订单' }])
    const read = vi.spyOn(f, 'arrayBuffer')
    await expect(readInputs([f], [{ name: 'log', content: 'a'.repeat(MAX_INPUT_BYTES - 5) }])).rejects.toThrow('256 KiB')
    expect(read).not.toHaveBeenCalled()
    await expect(readInputs([new File([new Uint8Array([255])], 'bad')], [])).rejects.toThrow('UTF-8')
  })
  it('拒绝路径、重名、二进制和需求正文冲突', () => {
    const file = (name: string, content = 'ok') => ({ name, content })
    expect(fileProblem([file('PRD.md')], true)).toContain('正文')
    expect(fileProblem([file('prd.md')], false)).toBeUndefined()
    expect(fileProblem([file('Log'), file('log')], false)).toContain('重复')
    expect(fileProblem([file('a/b')], false)).toContain('目录')
    expect(fileProblem([file('a', '\0')], false)).toContain('UTF-8')
    expect(fileProblem([file('说明.md', '中'.repeat(90000))], true)).toContain('256 KiB')
  })
})
