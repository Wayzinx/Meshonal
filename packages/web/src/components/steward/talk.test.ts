import { describe, expect, it } from 'vitest'
import type { DeviceAgentCapability, RuntimeCatalog, UserDevice } from '@meshonal/core'
import { agentName, agentState, deviceAgents, deviceModelEfforts, deviceModelIds, devicePath, dirMode, dirModes, dirName, findTarget, pickAgent, pickDeviceModel, pickDir, retitleGoal, submitDraft, talkBlocker, workspaceOptions, workspacePath, workspaceSelection } from './talk'

const mac: UserDevice = {
  id: 'device-1',
  displayName: 'MacBook',
  platform: 'mac',
  status: 'online',
  agents: [
    { harness: 'claude-code', displayName: 'Claude Code', available: true, state: 'ready' },
    { harness: 'codex', available: false, state: 'needs_login', reason: 'not logged in' },
  ],
  dirs: [
    { id: 'dapp', label: '~/code/app', git: true },
    { id: 'dnotes', label: '~/notes' },
  ],
}

describe('跟谁对话', () => {
  it('目录搜索不套用已隐藏的原选项，粘贴路径不会误用前缀匹配的其他目录', () => {
    expect(workspacePath(' ~/开发 目录 ')).toBe('~/开发 目录')
    expect(workspacePath('/Volumes/data')).toBe('/Volumes/data')
    expect(workspacePath('app')).toBeUndefined()
    expect(workspaceSelection(workspaceOptions(mac.dirs!, '其他'), 'dapp')).toBeUndefined()
    expect(workspaceSelection(workspaceOptions(mac.dirs!, '~/code'), 'dapp', '~/code')).toBeUndefined()
    expect(workspaceSelection(workspaceOptions(mac.dirs!, '~/code/app'), 'dapp', '~/code/app')).toBe(mac.dirs![0])
    expect(workspaceSelection(workspaceOptions(mac.dirs!, 'app'), 'dapp')).toBe(mac.dirs![0])
  })

  it('选 Agent：目录缺省第一个；同一台设备上换 Agent 保留目录和 worktree', () => {
    expect(pickAgent(mac, 'claude-code')).toEqual({ device: 'device-1', harness: 'claude-code', dir: 'dapp' })
    const chosen = pickAgent(mac, 'claude-code', { device: 'device-1', harness: 'codex', dir: 'dapp', workspace: 'worktree' })
    expect(chosen).toEqual({ device: 'device-1', harness: 'claude-code', dir: 'dapp', workspace: 'worktree' })
    // 换了设备就不带上一台的目录
    expect(pickAgent({ ...mac, id: 'device-2', dirs: undefined }, 'codex', chosen)).toEqual({ device: 'device-2', harness: 'codex' })
  })

  it('切换模型会重置思考强度，切换设备或 Agent 会重置两者，切目录会保留', () => {
    const runtime = { ...pickAgent(mac, 'claude-code'), model: 'sonnet', effort: 'high' as const }
    expect(pickDeviceModel(runtime, 'opus')).toEqual({ device: mac.id, harness: 'claude-code', dir: 'dapp', model: 'opus' })
    expect(pickDeviceModel(runtime)).toEqual(pickAgent(mac, 'claude-code'))
    expect(pickAgent(mac, 'claude-code', runtime)).toBe(runtime)
    expect(pickAgent(mac, 'codex', runtime)).not.toHaveProperty('model')
    expect(pickAgent({ ...mac, id: 'device-2' }, 'claude-code', runtime)).not.toHaveProperty('effort')
    expect(pickDir(runtime, mac.dirs![1]!, 'dir')).toMatchObject({ model: 'sonnet', effort: 'high', dir: 'dnotes' })
  })

  it('模型取设备上报；只补同一 Agent 自带目录里明确列出的思考档', () => {
    const agent: DeviceAgentCapability = { harness: 'trae', available: true, transport: 'cli', models: ['sol', 'fast', 'sol', ''] }
    const harness: RuntimeCatalog['harnesses'][number] = {
      id: 'trae', displayName: 'TRAE CLI', source: 'builtin', available: true, roles: [], accepts: [],
      capabilities: { effortOverride: true } as RuntimeCatalog['harnesses'][number]['capabilities'],
      own: { source: 'cache', models: [
        { id: 'sol', label: 'Sol', origin: 'harness', efforts: ['medium', 'high'] },
        { id: 'hub-only', label: 'Hub Only', origin: 'harness', efforts: ['max'] },
      ] },
    }
    const catalog: RuntimeCatalog = { harnesses: [harness], providers: [], pairings: [], enrichment: 'ok' }
    expect(deviceModelIds(agent)).toEqual(['sol', 'fast'])
    expect(deviceModelIds({ ...agent, transport: 'custom' })).toEqual([])
    expect(deviceModelIds({ ...agent, models: undefined })).toEqual([])
    expect(deviceModelEfforts(agent, 'sol', catalog)).toEqual(['medium', 'high'])
    expect(deviceModelEfforts(agent, 'fast', catalog)).toEqual([])
    expect(deviceModelEfforts(agent, 'hub-only', catalog)).toEqual([])
    expect(deviceModelEfforts(agent, undefined, catalog)).toEqual([])
    expect(deviceModelEfforts(agent, 'sol')).toEqual([])
    expect(deviceModelEfforts({ ...agent, harness: 'codex' }, 'sol', catalog)).toEqual([])
  })

  it('目录选项：Git 仓库多一项独立 worktree；Claude Code、Codex 多一项只读', () => {
    expect(dirModes(mac.dirs![0]!, 'claude-code')).toEqual(['dir', 'worktree', 'read'])
    expect(dirModes(mac.dirs![0]!, 'gemini-cli')).toEqual(['dir', 'worktree'])
    expect(dirModes(mac.dirs![1]!, 'codex')).toEqual(['dir', 'read'])
    expect(dirModes(mac.dirs![1]!, 'antigravity')).toEqual(['dir'])
    const runtime = pickAgent(mac, 'claude-code')
    const worktree = pickDir(runtime, mac.dirs![0]!, 'worktree')
    expect(dirMode(worktree)).toBe('worktree')
    expect(findTarget(worktree, [mac]).dir?.id).toBe('dapp')
    // 普通目录不能用 worktree，退回直接改
    expect(pickDir(worktree, mac.dirs![1]!, 'worktree')).toEqual({ device: 'device-1', harness: 'claude-code', dir: 'dnotes' })
    const readOnly = pickDir(worktree, mac.dirs![1]!, 'read')
    expect(readOnly).toEqual({ device: 'device-1', harness: 'claude-code', dir: 'dnotes', readOnly: true })
    expect(dirMode(readOnly)).toBe('read')
    expect(findTarget(readOnly, [mac]).dir?.id).toBe('dnotes')
    // 换成不能只读的 Agent，只读去掉；同一台设备上换回来的 Agent 保留只读
    expect(pickAgent(mac, 'gemini-cli', readOnly)).toEqual({ device: 'device-1', harness: 'gemini-cli', dir: 'dnotes' })
    expect(pickAgent(mac, 'codex', readOnly)).toEqual({ device: 'device-1', harness: 'codex', dir: 'dnotes', readOnly: true })
    expect(findTarget({ device: 'device-1', harness: 'claude-code' }, [mac]).dir?.id).toBe('dapp')
    expect(['~/code/app', '/srv/repo/', '~'].map(dirName)).toEqual(['app', 'repo', '~'])
  })

  it('目录按设备上报搜索，最近目录不挤掉其他选项，已撤销的目录不换到默认项', () => {
    const dirs = [...mac.dirs!, { id: 'dduplicate', label: '~/other/App' }]
    expect(workspaceOptions(dirs, '', 'dnotes').map(dir => dir.id)).toEqual(['dnotes', 'dapp', 'dduplicate'])
    expect(workspaceOptions(dirs, '  APP other  ', 'dnotes').map(dir => dir.id)).toEqual(['dduplicate'])
    expect(workspaceOptions(mac.dirs!, '~/other')).toEqual([])
    const stale = { device: mac.id, harness: 'claude-code', dir: 'revoked', workspace: 'worktree' as const }
    expect(pickAgent(mac, 'codex', stale)).toMatchObject({ dir: 'revoked', workspace: 'worktree' })
    expect(findTarget(stale, [mac]).dir).toBeUndefined()
  })

  it('只列装了的 Agent，能用的排前面', () => {
    const agents = [{ harness: 'pi', available: false, state: 'missing' as const }, ...mac.agents!].reverse()
    expect(deviceAgents({ ...mac, agents }).map((a) => a.harness)).toEqual(['claude-code', 'codex'])
  })

  it('CCA 切换时保留只读并清空上一账号的模型，模型数量和登录状态独立显示', () => {
    const pro = pickAgent(mac, 'claude-code.pro', { device: mac.id, harness: 'codex', readOnly: true })
    const max = pickAgent(mac, 'claude-code.max', { ...pro, model: 'pro-only' })
    expect(max).toMatchObject({ harness: 'claude-code.max', readOnly: true })
    expect(max.model).toBeUndefined()
    expect(dirModes(mac.dirs![1]!, 'claude-code.x.y')).not.toContain('read')
    const agy: DeviceAgentCapability = { harness: 'antigravity', available: true, models: ['a', 'a', 'b'], state: 'ready' }
    expect(agentName(agy.harness, agy)).toBe('Antigravity (agy)')
    expect(agentState(mac, agy)).toEqual({ ok: true, note: '2 个模型' })
    expect(agentState(mac, { ...agy, state: 'auth_unknown' }).note).toBe('2 个模型 · 登录状态未知')
  })

  it('不能选的 Agent 和发不出去的原因', () => {
    expect(agentState(mac, mac.agents![0]!)).toEqual({ ok: true, note: undefined })
    expect(agentState(mac, mac.agents![1]!)).toEqual({ ok: false, note: '未登录' })
    expect(agentState({ ...mac, status: 'offline' }, mac.agents![0]!)).toEqual({ ok: false, note: '设备离线' })
    const runtime = { device: 'device-1', harness: 'claude-code', dir: 'dnotes' }
    expect(talkBlocker(runtime, [mac])).toBeUndefined()
    expect(talkBlocker(runtime, undefined)).toBeUndefined()
    expect(talkBlocker(runtime, [])).toBe('这台设备已经移除了')
    expect(talkBlocker(runtime, [{ ...mac, status: 'offline' }])).toContain('离线')
    expect(talkBlocker({ ...runtime, harness: 'codex' }, [mac])).toBe('Codex：未登录')
  })

  it('会话头的设备 › Agent › 目录', () => {
    expect(devicePath({ device: 'device-1', harness: 'claude-code', dir: 'dnotes' }, [mac])).toBe('MacBook › Claude Code › ~/notes')
    expect(devicePath({ device: 'gone', harness: 'codex' }, [mac])).toBe('已移除的设备 › Codex')
    expect(findTarget({ device: 'device-1', harness: 'claude-code' }, [mac]).dir?.id).toBe('dapp')
  })

  it('提交到空间只使用所选回复，不附带私人会话名、设备或目录', () => {
    expect(submitDraft('## 结论\n两份笔记都过期了')).toEqual({
      title: '结论',
      description: '目标：结论\n\n## 结论\n两份笔记都过期了',
    })
    expect(submitDraft('\n## 结论\n两份').title).toBe('结论')
    // 改标题时目标行跟着改，人改过目标行就不再跟
    expect(retitleGoal('目标：看看笔记\n\n正文', '看看笔记', '清理笔记')).toBe('目标：清理笔记\n\n正文')
    expect(retitleGoal('目标：归档过期纪要\n\n正文', '看看笔记', '清理笔记')).toBe('目标：归档过期纪要\n\n正文')
  })
})
