import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SpaceMember } from '@meshonal/core'
import { afterEach, describe, expect, it } from 'vitest'
import type { LoginProfile, LoginProvider } from './providers.js'
import { AuthFlowError, IdentityService, parseMatchers, safeNext, type IdentityServiceOptions, type SpaceMembers } from './service.js'

let root: string | undefined
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined })

/** 授权码就是要登录的人：测试里 code = profiles 的键 */
function fakeProvider(id: string, kind: LoginProvider['kind'], profiles: Record<string, Omit<LoginProfile, 'provider'>>, appId?: string): LoginProvider {
  return {
    id, kind, label: id, ...(appId ? { appId } : {}),
    async authorizeUrl({ state }) { return `https://login.example/${id}?state=${state}` },
    async exchange({ code }) {
      const profile = profiles[code]
      if (!profile) throw new Error('code 无效')
      return { provider: id, ...profile }
    },
  }
}

const people = {
  alice: { subject: '1', login: 'alice-gh', name: 'Alice', emails: ['alice@corp.com'] },
  bob: { subject: '2', login: 'bob', name: 'Bob', emails: ['bob@gmail.com'] },
  carol: { subject: '3', login: 'carol', name: 'Carol', emails: ['carol@corp.com'] },
  mallory: { subject: '4', login: 'mallory', name: 'Mallory', emails: [] },
}

const members: SpaceMember[] = [
  { id: 'alice', name: 'Alice', role: 'owner', email: 'Alice@Corp.com' },
  { id: 'bob', name: 'Bob', role: 'member' },
  { id: 'dave', name: 'Dave', role: 'viewer' },
]

async function setup(extra: Partial<IdentityServiceOptions> = {}, spaces: SpaceMembers[] = [{ spaceId: 'alpha', members }]) {
  root = await mkdtemp(join(tmpdir(), 'meshonal-identity-service-'))
  let now = Date.parse('2026-12-04T00:00:00Z')
  const service = new IdentityService({ root, providers: [fakeProvider('github', 'github', people)], directory: async () => spaces,
    admins: 'github:nobody', now: () => now, ...extra })
  await service.load()
  /** 走一遍完整登录：开始 → 登录方回调（同一个浏览器带着 state cookie） */
  const login = async (code: string, input: { invite?: string; bootstrap?: string; provider?: string; link?: string } = {}) => {
    const provider = input.provider ?? 'github'
    const { state } = await service.startLogin(provider, { redirectUri: 'http://hub/cb', next: '/s/alpha', ...input })
    return service.finishLogin(provider, { code, state, browserState: state })
  }
  return { service, login, tick: (ms: number) => { now += ms } }
}

const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: unknown) => error instanceof AuthFlowError ? error.code : String(error))

describe('账号认领', () => {
  it('登录方确认过的邮箱和成员登记的邮箱一致时认领该成员；同名但没有确证的新账号拿不到别人的成员 id', async () => {
    const { service, login } = await setup({ allow: 'github:bob' })
    const alice = await login('alice')
    expect(alice.user.id).toBe('alice')
    expect(alice.next).toBe('/s/alpha')
    expect(service.authenticate(alice.token)?.user.id).toBe('alice')
    // GitHub 登录名恰好叫 bob，但成员 bob 没登记邮箱：只能得到一个新 id，不能继承 bob 的权限
    expect((await login('bob')).user.id).toBe('bob-2')
  })

  it('没被邀请、不在名单里的人登录不进来；名单可以按企业邮箱域放开', async () => {
    const closed = await setup()
    expect(await code(closed.login('carol'))).toBe('not_invited')
    await rm(root!, { recursive: true, force: true })
    const open = await setup({ allow: 'email:*@corp.com' })
    expect((await open.login('carol')).user.id).toBe('carol')
  })

  it('邀请链接只能认领一次、过期作废，且不能邀请已被认领的成员', async () => {
    const { service, login, tick } = await setup()
    await login('alice')
    await expect(service.createInvite('alpha', 'alice', 'alice')).rejects.toThrow('已经有人认领')
    const first = await service.createInvite('alpha', 'bob', 'alice')
    const token = new URL(first.path, 'http://hub').searchParams.get('invite')!
    expect((await login('mallory', { invite: token })).user.id).toBe('bob')
    expect(await code(login('carol', { invite: token }))).toBe('invite_invalid')
    const late = new URL((await service.createInvite('alpha', 'dave', 'alice')).path, 'http://hub').searchParams.get('invite')!
    tick(8 * 24 * 60 * 60_000)
    expect(await code(login('carol', { invite: late }))).toBe('invite_invalid')
  })

  it('首个账号用启动时的一次性链接认领第一个 owner，并成为管理员；链接只能用一次', async () => {
    const { service, login } = await setup({ admins: undefined })
    const path = service.bootstrapPath!
    expect(path).toMatch(/^\/login\?bootstrap=/)
    const token = new URL(path, 'http://hub').searchParams.get('bootstrap')!
    expect(await code(login('mallory', { bootstrap: 'guess' }))).toBe('not_invited')
    const first = await login('mallory', { bootstrap: token })
    expect(first.user).toMatchObject({ id: 'alice', admin: true })
    expect(service.bootstrapPath).toBeUndefined()
    expect(await code(login('carol', { bootstrap: token }))).toBe('not_invited')
  })

  it('没配管理员名单时，第一个账号（凭邮箱认领进来的也算）是管理员，之后的不是', async () => {
    const { login } = await setup({ admins: undefined, allow: 'email:*@corp.com' })
    expect((await login('alice')).user).toMatchObject({ id: 'alice', admin: true })
    expect((await login('carol')).user.admin).toBeUndefined()
  })

  it('配了管理员名单就不生成首个账号链接；名单里的人直接登录并标记为管理员', async () => {
    const { service, login } = await setup({ admins: 'github:mallory' })
    expect(service.bootstrapPath).toBeUndefined()
    expect((await login('mallory')).user).toMatchObject({ id: 'mallory', admin: true })
  })

  it('飞书 open_id 只在和机器人同一个应用时对得上群绑定', async () => {
    const feishu = { ou: { subject: 'ou_abc', name: '张三', emails: [] } }
    const spaces = [{ spaceId: 'alpha', members, feishu: [{ openId: 'ou_abc', memberId: 'dave' }] }]
    const same = await setup({ providers: [fakeProvider('feishu', 'feishu', feishu, 'cli_bot')], feishuBotAppId: 'cli_bot' }, spaces)
    expect((await same.login('ou', { provider: 'feishu' })).user.id).toBe('dave')
    await rm(root!, { recursive: true, force: true })
    const other = await setup({ providers: [fakeProvider('feishu', 'feishu', feishu, 'cli_login')], feishuBotAppId: 'cli_bot' }, spaces)
    expect(await code(other.login('ou', { provider: 'feishu' }))).toBe('not_invited')
  })
})

describe('登录流程与会话', () => {
  it('回调必须带着发起登录的浏览器里的 state，且 state 只能用一次', async () => {
    const { service } = await setup()
    const { state } = await service.startLogin('github', { redirectUri: 'http://hub/cb' })
    expect(await code(service.finishLogin('github', { code: 'alice', state, browserState: 'attacker' }))).toBe('state_invalid')
    expect(await code(service.finishLogin('github', { code: 'alice', state, browserState: state }))).toBe('state_invalid')
  })

  it('会话过期失效，剩余不到一半时顺延；退出、停用后立即失效', async () => {
    const { service, login, tick } = await setup({ sessionTtlMs: 10 * 60_000 })
    const { token } = await login('alice')
    tick(6 * 60_000)
    expect(service.authenticate(token)?.user.id).toBe('alice')
    await new Promise(resolve => setTimeout(resolve, 20))
    tick(6 * 60_000)
    expect(service.authenticate(token)?.user.id).toBe('alice')
    tick(11 * 60_000)
    expect(service.authenticate(token)).toBeUndefined()

    const again = await login('alice')
    await service.logout(again.token)
    expect(service.authenticate(again.token)).toBeUndefined()
    const third = await login('alice')
    await service.setDisabled('alice', true)
    expect(service.authenticate(third.token)).toBeUndefined()
    expect(await code(login('alice'))).toBe('disabled')
  })

  it('绑定第二种登录方式；同一个外部账号不能绑到两个人身上；至少保留一种', async () => {
    const providers = [fakeProvider('github', 'github', people), fakeProvider('google', 'google', { g: { subject: 'g1', name: 'Alice G', emails: ['alice@gmail.com'] } })]
    const { service, login } = await setup({ providers, allow: 'github:carol' })
    await login('alice')
    await login('carol')
    const linked = await login('g', { provider: 'google', link: 'alice' })
    expect(linked.token).toBeUndefined()
    expect(linked.user.identities.map(item => item.provider)).toEqual(['github', 'google'])
    expect((await login('g', { provider: 'google' })).user.id).toBe('alice')
    expect(await code(login('g', { provider: 'google', link: 'carol' }))).toBe('identity_taken')
    await service.unlink('alice', 'github', '1')
    await expect(service.unlink('alice', 'google', 'g1')).rejects.toThrow('至少要保留')
  })

  it('账号库是 0600 文件，重启后还在；没启用登录时不在磁盘上留目录', async () => {
    const first = await setup()
    const { token } = await first.login('alice')
    expect((await stat(join(root!, 'identity.json'))).mode & 0o777).toBe(0o600)
    // 时钟要和登录时一致：离登录太久会在后台续期写盘，和清理临时目录撞上
    const reloaded = new IdentityService({ root: root!, providers: [fakeProvider('github', 'github', people)], directory: async () => [], now: () => Date.parse('2026-12-04T00:00:00Z') })
    await reloaded.load()
    expect(reloaded.authenticate(token)?.user.id).toBe('alice')
    const off = new IdentityService({ root: join(root!, 'off'), providers: [], directory: async () => [] })
    await off.load()
    await expect(stat(join(root!, 'off'))).rejects.toThrow('ENOENT')
  })
})

describe('名单与跳转', () => {
  it('不允许放开所有 GitHub / Google 用户', () => {
    expect(parseMatchers('email:*@corp.com, github:Octocat feishu:*')).toEqual([['email', '*@corp.com'], ['github', 'octocat'], ['feishu', '*']])
    expect(() => parseMatchers('github:*')).toThrow('不能放开')
    expect(() => parseMatchers('email:*')).toThrow('不能放开')
    expect(() => parseMatchers('wechat:x')).toThrow('不认识')
  })

  it('登录后只跳回站内地址', () => {
    expect(safeNext('/s/alpha?tab=1')).toBe('/s/alpha?tab=1')
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '/api/auth/logout', undefined]) expect(safeNext(bad)).toBe('/')
  })
})
