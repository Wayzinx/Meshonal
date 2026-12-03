import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject, openProject, type GitForgeConfig } from '@meshonal/core'
import { pollGitForgeOnce, validateGitForgeConfig, type GitForgeCliExecInput } from './gitforge-cli.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function sampleForge(mode: GitForgeConfig['mode'] = 'advise'): GitForgeConfig {
  return {
    id: 'gitlab-corp',
    name: '内网 GitLab',
    termPr: 'MR',
    enabled: true,
    mode,
    botLogin: 'meshonalbot',
    authErrorPatterns: ['401 Unauthorized'],
    poll: {
      cmd: ['glab', 'api', 'projects/{{repo}}/notes'],
      fields: {
        id: 'id',
        number: 'mr_iid',
        authorId: 'author.id',
        authorLogin: 'author.username',
        body: 'body',
        createdAt: 'created_at',
        url: 'url',
      },
    },
    comment: {
      cmd: ['glab', 'mr', 'note', '{{number}}', '--repo', '{{repo}}', '--message', '-'],
      stdinBody: true,
    },
    bindings: [{
      repo: 'team/payment-core',
      privateReplies: true,
      members: { '1001': 'alice' },
    }],
  }
}

describe('gitforge-cli', () => {
  it('首次轮询仅记水位线不重放旧评论，后续新评论按 mode 门控并用 stdin 回帖', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-gitforge-'))
    dirs.push(dir)
    const init = await initProject(dir, { name: 'forge-space', layout: 'space' })
    await writeFile(join(dir, 'meshonal.config.json'), JSON.stringify({
      ...init.config,
      space: { id: 'forge' },
      members: [{ id: 'alice', name: 'Alice', role: 'owner' }],
    }), 'utf8')
    const stores = await openProject(dir)
    const forge = sampleForge('advise')

    const calls: GitForgeCliExecInput[] = []
    let round = 0
    const runner = async (input: GitForgeCliExecInput) => {
      calls.push(input)
      if (input.cmd[1] === 'api') {
        round++
        const notes = round === 1
          ? [{ id: 'old-1', mr_iid: '12', author: { id: '1001', username: 'alice' }, body: '@meshonalbot 历史旧消息', created_at: '2026-11-27T00:00:00Z' }]
          : [
              { id: 'old-1', mr_iid: '12', author: { id: '1001', username: 'alice' }, body: '@meshonalbot 历史旧消息', created_at: '2026-11-27T00:00:00Z' },
              { id: 'new-2', mr_iid: '15', author: { id: '1001', username: 'alice' }, body: '@meshonalbot /workflow sdlc 直接改代码', created_at: '2026-11-28T10:00:00Z' },
            ]
        return { stdout: JSON.stringify(notes), stderr: '', exitCode: 0 }
      }
      return round === 2 ? { stdout: '', stderr: 'temporary failure', exitCode: 1 } : { stdout: 'ok', stderr: '', exitCode: 0 }
    }

    forge.authErrorPatterns!.push('old-1') // 成功 JSON 的普通字段不能作为鉴权失败凭据
    const first = await pollGitForgeOnce(stores, forge, {}, runner)
    expect(first.initializedRepos).toEqual(['team/payment-core'])
    expect(first.processed).toBe(0)

    const second = await pollGitForgeOnce(stores, forge, {}, runner)
    expect(second.processed).toBe(1)
    expect(second.replied).toBe(0)
    const third = await pollGitForgeOnce(stores, forge, {}, runner)
    expect(third).toMatchObject({ processed: 0, replied: 1 })
    const fourth = await pollGitForgeOnce(stores, forge, {}, runner)
    expect(fourth).toMatchObject({ processed: 0, replied: 0 })
    const replies = calls.filter(c => c.cmd[1] === 'mr')
    expect(replies).toHaveLength(2)
    expect(replies[1]).toEqual(replies[0])
    expect(replies[0]?.cmd).toEqual(['glab', 'mr', 'note', '15', '--repo', 'team/payment-core', '--message', '-'])
    expect(replies[0]?.stdin).toContain('advise 只读建议模式')
    expect(replies[0]?.stdin).toMatch(/<!-- meshonal:gitforge:gitlab-corp:[0-9a-f-]+ -->$/)
  })

  it('命中鉴权错误模式立即暂停并拒绝非法仓库名防参数注入', async () => {
    const bad = sampleForge('notify')
    bad.bindings[0]!.repo = '--upload-pack=evil'
    expect(() => validateGitForgeConfig(bad)).toThrow(/不合法/)

    const dir = await mkdtemp(join(tmpdir(), 'meshonal-gitforge-auth-'))
    dirs.push(dir)
    const stores = await initProject(dir)
    const forge = sampleForge('notify')
    const paused = await pollGitForgeOnce(stores, forge, {}, async () => ({
      stdout: '',
      stderr: 'HTTP 401 Unauthorized',
      exitCode: 1,
    }))
    expect(paused.pausedReason).toContain('401 Unauthorized')

    // 已暂停状态下不再继续调用 CLI
    let invoked = false
    const skipped = await pollGitForgeOnce(stores, forge, {}, async () => {
      invoked = true
      return { stdout: '[]', stderr: '', exitCode: 0 }
    })
    expect(invoked).toBe(false)
    expect(skipped.pausedReason).toContain('401 Unauthorized')
  })
})
