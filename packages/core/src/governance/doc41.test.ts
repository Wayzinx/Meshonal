import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EncryptedMemberVault } from '../secrets/member-vault.js'
import { authorizeConnectionAction, revokeActionRule, saveActionRule } from './connection-gateway.js'
import { reserveScopedBudget, scopedBudgetStatus, settleScopedBudget } from '../engine/scoped-budget.js'
import { CheckoutConflictError, checkoutRequirementLease, formatGoalAncestry, ingestTrigger, readSpillPayload, releaseRequirementLease, subscribeThread } from '../inbox/triggers.js'
import { exportSpacePack, importSpacePack } from '../space/portability.js'
import { initProject, openProject } from '../store/project.js'
import type { ExternalConnectionConfig, ScopedBudgetPolicy } from '../types.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('docs/design/41 个人加密凭据库、三级连接网关、多层预算、Trigger Inbox 与空间移植', () => {
  it('AES-256-GCM 个人凭据库：跨空间/跨成员 AAD 防挪用、绝不回显明文', async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), 'meshonal-vault-'))
    dirs.push(vaultRoot)
    const vault = new EncryptedMemberVault(vaultRoot)
    const view = await vault.setPat({
      spaceId: 'sp1',
      memberId: 'alice',
      connectionId: 'github',
      token: 'ghp_aliceSecretToken1234567890',
      accountLabel: '@alice',
    })
    expect(view.status).toBe('valid')
    expect(JSON.stringify(view)).not.toContain('ghp_aliceSecretToken')

    // 落盘密文不能包含明文
    const rawFile = await readFile(join(vaultRoot, 'spaces', 'sp1', 'members', 'alice.vault.enc'), 'utf8')
    expect(rawFile).not.toContain('ghp_aliceSecretToken')

    const resolved = await vault.resolve({ spaceId: 'sp1', memberId: 'alice', connectionId: 'github' })
    expect(resolved?.token).toBe('ghp_aliceSecretToken1234567890')

    // 模拟将 alice 的加密文件复制到 bob 下尝试跨成员挪用 -> AAD 校验必失败
    await writeFile(join(vaultRoot, 'spaces', 'sp1', 'members', 'bob.vault.enc'), rawFile)
    await expect(vault.resolve({ spaceId: 'sp1', memberId: 'bob', connectionId: 'github' })).rejects.toThrow()
  })

  it('凭据库首次并发初始化的各成员数据均可由新实例解密', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-vault-race-'))
    dirs.push(dir)
    const credentials = Array.from({ length: 24 }, (_, i) => ({ spaceId: 'space', memberId: `member-${i}`, connectionId: 'forge', token: `fixture-${i}` }))
    await Promise.all(credentials.map(value => new EncryptedMemberVault(dir).setPat(value)))
    const reader = new EncryptedMemberVault(dir)
    const resolved = await Promise.all(credentials.map(value => reader.resolve(value)))
    expect(resolved.map(value => value?.token)).toEqual(credentials.map(value => value.token))
  })

  it('三级外部连接网关：角色资格、可撤销规则覆盖、personal_required Fail-Closed 不借用他人 Token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-gw-'))
    dirs.push(dir)
    const vault = new EncryptedMemberVault(join(dir, 'vault'))
    await vault.setPat({ spaceId: 'sp1', memberId: 'alice', connectionId: 'gh', token: 'ghp_alice_12345678901234567890', accountLabel: '@alice' })

    const conn: ExternalConnectionConfig = {
      id: 'gh',
      kind: 'github',
      authMode: 'personal_required',
      allowedRoles: ['steward', 'release'],
      actionPolicies: { 'pr.read': 'allow', 'pr.merge': 'ask', 'branch.delete': 'deny' },
    }

    // 1. 角色不符拒绝
    const deniedRole = await authorizeConnectionAction({
      meshonalDir: dir, spaceId: 'sp1', connection: conn, responsibleUser: 'alice', role: 'dev', action: 'pr.read', vault,
    })
    expect(deniedRole.decision).toBe('deny')

    // 2. 未绑定个人凭据的 bob 触发 personal_required -> Fail-Closed 绝不借用 alice
    const bobNoCred = await authorizeConnectionAction({
      meshonalDir: dir, spaceId: 'sp1', connection: conn, responsibleUser: 'bob', role: 'steward', action: 'pr.read', vault,
    })
    expect(bobNoCred.decision).toBe('deny')
    expect(bobNoCred.reason).toContain('Fail-Closed')

    // 3. alice 调 pr.merge 默认 ask -> 保存可撤销规则后变 allow -> 撤销后回到 ask
    const beforeRule = await authorizeConnectionAction({
      meshonalDir: dir, spaceId: 'sp1', connection: conn, responsibleUser: 'alice', role: 'steward', action: 'pr.merge', vault,
    })
    expect(beforeRule.decision).toBe('ask')
    expect(beforeRule.credential?.token).toBe('ghp_alice_12345678901234567890')

    const rule = await saveActionRule(dir, {
      spaceId: 'sp1', memberId: 'alice', role: 'steward', connectionId: 'gh', action: 'pr.merge', decision: 'allow',
    })
    const withRule = await authorizeConnectionAction({
      meshonalDir: dir, spaceId: 'sp1', connection: conn, responsibleUser: 'alice', role: 'steward', action: 'pr.merge', vault,
    })
    expect(withRule.decision).toBe('allow')
    expect(withRule.matchedRuleId).toBe(rule.id)

    expect(await revokeActionRule(dir, rule.id, { spaceId: 'sp1', memberId: 'bob' })).toBeUndefined()
    expect((await authorizeConnectionAction({ meshonalDir: dir, spaceId: 'sp1', connection: conn, responsibleUser: 'alice', role: 'steward', action: 'pr.merge', vault })).decision).toBe('allow')
    await revokeActionRule(dir, rule.id, { spaceId: 'sp1', memberId: 'alice' })
    const afterRevoke = await authorizeConnectionAction({
      meshonalDir: dir, spaceId: 'sp1', connection: conn, responsibleUser: 'alice', role: 'steward', action: 'pr.merge', vault,
    })
    expect(afterRevoke.decision).toBe('ask')
  })

  it('跨运行多层预算预留、硬停与结算释放', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-budget-'))
    dirs.push(dir)
    const policies: ScopedBudgetPolicy[] = [
      { id: 'space-monthly', scope: { kind: 'space' }, period: 'monthly', maxCostUsd: 10, warnAtRatio: 0.8, hardStop: true },
    ]
    const r1 = await reserveScopedBudget(dir, policies, { estimatedCostUsd: 8.5 })
    expect(r1.allowed).toBe(true)
    expect(r1.warnings).toHaveLength(1)

    // 第二个并发运行若预留 $3 会超 $10 硬上限 -> 拒绝
    const r2 = await reserveScopedBudget(dir, policies, { estimatedCostUsd: 3 })
    expect(r2.allowed).toBe(false)
    expect(r2.exhaustedPolicyId).toBe('space-monthly')

    // r1 按实际 $2 结算后，额度释放，r2 可正常预留
    await settleScopedBudget(dir, r1.reservationIds, { tokens: 1000, costUsd: 2 })
    const r3 = await reserveScopedBudget(dir, policies, { estimatedCostUsd: 3 })
    expect(r3.allowed).toBe(true)
    const status = await scopedBudgetStatus(dir, policies)
    expect(status[0]!.usedCostUsd).toBe(5)
  })

  it('Trigger Inbox 分流、订阅直达绕过管家、超 700 字 Inline & Spill、目标谱系与原子认领锁', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-inbox-'))
    dirs.push(root)
    await initProject(root, { name: 'inbox-space' })
    const stores = await openProject(root)
    stores.config.project.objectives = [{ id: 'obj-q4', title: 'Q4 交付效率翻倍' }]
    const req = await stores.workspaces.createRequirement({ id: 'REQ-41', title: '接入个人凭据库' })
    await stores.workspaces.updateRequirement(req.id, { objectiveId: 'obj-q4' })

    const ancestry = await formatGoalAncestry(stores, req.id, '实现加密库单测')
    expect(ancestry).toContain('Q4 交付效率翻倍')
    expect(ancestry).toContain('REQ-41')

    // 订阅 PR 线程直接路由给 worker，绕过管家
    await subscribeThread(stores.meshonalDir, { threadKey: 'pr:42', targetKind: 'worker', targetId: 'mac-1', requirementId: req.id })
    const bigBody = 'A'.repeat(900)
    const first = await ingestTrigger(stores, { source: 'github', threadKey: 'pr:42', idempotencyKey: 'evt-1', text: bigBody })
    expect(first.duplicate).toBe(false)
    expect(first.bypassedSteward).toBe(true)
    expect(first.item.routedTo).toBe('worker:mac-1')
    expect(first.item.spillId).toBeTruthy()
    expect(await readSpillPayload(stores.meshonalDir, first.item.spillId!)).toBe(bigBody)

    // 幂等重放不重复建条
    const dup = await ingestTrigger(stores, { source: 'github', threadKey: 'pr:42', idempotencyKey: 'evt-1', text: bigBody })
    expect(dup.duplicate).toBe(true)

    // 原子认领锁防并发双跑
    const lease = await checkoutRequirementLease(stores.meshonalDir, req.id, 'goal-drive')
    await expect(checkoutRequirementLease(stores.meshonalDir, req.id, 'cron-auto')).rejects.toThrow(CheckoutConflictError)
    await releaseRequirementLease(stores.meshonalDir, req.id, lease.token)
    await expect(checkoutRequirementLease(stores.meshonalDir, req.id, 'cron-auto')).resolves.toBeTruthy()
  })

  it('空间整包导出导入：疑似明文密钥拦截、dry-run 冲突预览、导入后自动化默认暂停', async () => {
    const src = await mkdtemp(join(tmpdir(), 'meshonal-exp-src-'))
    const dst = await mkdtemp(join(tmpdir(), 'meshonal-exp-dst-'))
    dirs.push(src, dst)
    await initProject(src, { name: 'source-space' })
    await initProject(dst, { name: 'dest-space' })
    const stores = await openProject(src)
    stores.config.automations = [{ id: 'nightly', title: '夜间巡检', enabled: true, trigger: { schedule: '0 2 * * *' }, action: { kind: 'digest' } }]
    await mkdir(join(src, 'agents'), { recursive: true })
    await writeFile(join(src, 'agents', 'dev.md'), '# Dev Agent\n只改允许目录。\n')

    stores.config.providers = { proxy: { protocol: 'openai-chat', headers: { 'x-custom-auth': 'opaque-fixture' }, apiKeyEnv: 'MY_PROXY_KEY' } }
    stores.config.harnessOverrides = { codex: { env: { OPAQUE_AUTH: 'opaque-fixture-env' } } }
    const png = Buffer.from([137, 80, 78, 71, 0, 255])
    await mkdir(join(src, 'skills', 'review'), { recursive: true })
    await writeFile(join(src, 'skills', 'review', 'icon.png'), png)
    await mkdir(join(src, 'flows'))
    await writeFile(join(src, 'flows', 'demo.workflow.ts'), "import './helpers.js'\n")
    await writeFile(join(src, 'flows', 'helpers.ts'), 'export const result = 42\n')
    stores.paths.workflows = join(src, 'flows')
    const pack = await exportSpacePack(stores)
    expect(pack.contents['meshonal.config.template.json']).not.toContain('opaque-fixture')
    expect(pack.contents['meshonal.config.template.json']).toContain('MY_PROXY_KEY')
    expect(pack.manifest.files.some((f) => f.path === 'agents/dev.md')).toBe(true)
    expect(pack.manifest.pausedOnImport).toContain('automation:nightly')

    const dry = await importSpacePack(dst, pack, { dryRun: true })
    expect(dry.applied).toBe(0)
    expect(dry.pausedAutomations).toContain('nightly')

    const damaged = structuredClone(pack)
    damaged.contents['meshonal.config.template.json'] += '\n'
    await expect(importSpacePack(dst, damaged, { dryRun: false, strategy: 'overwrite' })).rejects.toThrow(/清单不匹配/)
    await expect(readFile(join(dst, 'agents', 'dev.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    const applied = await importSpacePack(dst, pack, { dryRun: false, strategy: 'overwrite' })
    expect(applied.applied).toBeGreaterThan(0)
    expect(await readFile(join(dst, 'skills', 'review', 'icon.png'))).toEqual(png)
    expect(await readFile(join(dst, 'workflows', 'helpers.ts'), 'utf8')).toContain('42')
    const tpl = JSON.parse(await readFile(join(dst, 'meshonal.config.template.json'), 'utf8')) as { automations: Array<{ enabled: boolean }> }
    expect(tpl.automations[0]!.enabled).toBe(false)

    // 若文件含疑似明文 API Key，导出必须阻断
    await writeFile(join(src, 'agents', 'leak.md'), 'token=ghp_1234567890abcdefghij1234567890')
    await expect(exportSpacePack(stores)).rejects.toThrow('空间导出拦截')
  })
})
