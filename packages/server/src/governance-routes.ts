import {
  EncryptedMemberVault,
  exportSpacePack,
  importSpacePack,
  listActionRules,
  readSpillPayload,
  requireRole,
  revokeActionRule,
  saveActionRule,
  scopedBudgetStatus,
  verifyEgressLedger,
  type BridgePrivacyConfig,
  type SpacePackBundle,
} from '@meshonal/core'
import { discoverExternalSessions, resolveRuntimeEngine, testPrivacyConfig } from '@meshonal/harness'
import { actor, body, HttpError, safeId, text } from './http.js'
import type { Handler } from './routes.js'
import { spaceId } from './space.js'

/**
 * 38–41 治理、隐私试测、可选运行时探测、个人凭据加密库与空间可移植性路由。
 */
export function governanceRoutes(add: (method: string, path: string, handler: Handler) => void): void {
  const vault = new EncryptedMemberVault()

  // 38：协议桥隐私脱敏规则试测（纯内存、无副作用）
  add('POST', '/api/space/bridge/privacy/test', async ({ stores, request }) => {
    requireRole(stores, actor(request, stores), 'member', 'bridge.privacy.test')
    const input = await body(request)
    const sample = text(input.text, 'text')
    const cfg = (input.config && typeof input.config === 'object' ? input.config : stores.config.bridge?.privacy) as BridgePrivacyConfig | undefined
    return testPrivacyConfig(sample, cfg ?? { enabled: true })
  })

  // 39：Off-Machine Egress 外发哈希链校验
  add('GET', '/api/space/security/egress/verify', async ({ stores, request }) => {
    requireRole(stores, actor(request, stores), 'viewer', 'security.egress.verify')
    return verifyEgressLedger(stores.meshonalDir)
  })

  // 40：运行时底座状态（herdr 可选探测）与本机外部终端会话只读发现
  add('GET', '/api/space/runtime/engine', async ({ stores }) => {
    return resolveRuntimeEngine(stores.config.sandbox?.runtimeEngine ?? 'auto', stores.config.sandbox?.herdrSocketPath)
  })
  add('GET', '/api/space/devices/external-sessions', async ({ stores, request }) => {
    requireRole(stores, actor(request, stores), 'member', 'devices.external_sessions')
    // 仅设备管理员在启动环境中显式列出的空间可以发现会话，不能由空间内配置扩大范围。
    const { realpath } = await import('node:fs/promises')
    const { delimiter, relative, isAbsolute, sep } = await import('node:path')
    const root = await realpath(stores.projectDir)
    const allowed = (process.env.MESHONAL_SESSION_DISCOVERY_ROOTS ?? '').split(delimiter).filter(isAbsolute)
    if (!allowed.includes(root)) return []
    const sessions = await discoverExternalSessions({ maxSessions: 150 })
    const scoped = await Promise.all(sessions.map(async session => {
      if (!isAbsolute(session.cwd)) return undefined
      const cwd = await realpath(session.cwd).catch(() => undefined)
      if (!cwd) return undefined
      const rel = relative(root, cwd)
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
      return { harness: session.harness, sessionId: session.sessionId, projectName: session.projectName, updatedAt: session.updatedAt }
    }))
    return scoped.filter(Boolean).slice(0, 20)
  })

  // 41：成员个人加密凭据库（PAT 首发，绝不回显明文；只允许操作调用者本人凭据）
  add('GET', '/api/space/credentials', async ({ stores, request }) => {
    const me = actor(request, stores)
    if (me.type !== 'human') throw new HttpError(403, '仅真人成员可查询个人凭据视图')
    return vault.listViews(spaceId(stores), me.id)
  })
  add('PUT', '/api/space/credentials/:connectionId', async ({ stores, params, request }) => {
    const me = actor(request, stores)
    if (me.type !== 'human') throw new HttpError(403, '仅真人成员可绑定个人凭据')
    const input = await body(request)
    const token = text(input.token, 'token')
    return vault.setPat({
      spaceId: spaceId(stores),
      memberId: me.id,
      connectionId: safeId(params.connectionId!),
      token,
      accountLabel: typeof input.accountLabel === 'string' ? input.accountLabel.trim() : undefined,
      scopes: Array.isArray(input.scopes) ? input.scopes.filter((s): s is string => typeof s === 'string') : undefined,
      expiresAt: typeof input.expiresAt === 'string' ? input.expiresAt : undefined,
    })
  })
  add('DELETE', '/api/space/credentials/:connectionId', async ({ stores, params, request }) => {
    const me = actor(request, stores)
    if (me.type !== 'human') throw new HttpError(403, '仅真人成员可吊销个人凭据')
    await vault.revoke({ spaceId: spaceId(stores), memberId: me.id, connectionId: safeId(params.connectionId!) })
    return { ok: true }
  })

  // 41：外部连接三级动作可撤销规则管理
  add('GET', '/api/space/governance/rules', async ({ stores, url }) => {
    return listActionRules(stores.meshonalDir, { activeOnly: url.searchParams.get('active') === '1' })
  })
  add('POST', '/api/space/governance/rules', async ({ stores, request }) => {
    const me = actor(request, stores)
    if (me.type !== 'human') throw new HttpError(403, '仅真人成员可保存可撤销授权规则')
    requireRole(stores, me, 'member', 'connection.grant_rule')
    const input = await body(request)
    return saveActionRule(stores.meshonalDir, {
      spaceId: spaceId(stores),
      memberId: me.id,
      role: text(input.role, 'role'),
      connectionId: safeId(text(input.connectionId, 'connectionId')),
      action: text(input.action, 'action'),
      resourceGlob: typeof input.resourceGlob === 'string' ? input.resourceGlob : undefined,
      decision: input.decision === 'deny' ? 'deny' : 'allow',
      expiresAt: typeof input.expiresAt === 'string' ? input.expiresAt : undefined,
    })
  })
  add('DELETE', '/api/space/governance/rules/:ruleId', async ({ stores, params, request }) => {
    const me = actor(request, stores)
    if (me.type !== 'human') throw new HttpError(403, '仅真人成员可撤销规则')
    const revoked = await revokeActionRule(stores.meshonalDir, params.ruleId!, { spaceId: spaceId(stores), memberId: me.id })
    if (!revoked) throw new HttpError(404, '规则不存在')
    return revoked
  })

  // 41：跨运行多层预算状态与 Trigger Inbox 溢写全文查看
  add('GET', '/api/space/budgets/scoped', async ({ stores }) => {
    return scopedBudgetStatus(stores.meshonalDir, stores.config.budgetPolicies ?? [])
  })
  add('GET', '/api/space/inbox/spills/:spillId', async ({ stores, params }) => {
    try {
      const content = await readSpillPayload(stores.meshonalDir, params.spillId!)
      if (content === undefined) throw new HttpError(404, '溢写载荷不存在')
      return { spillId: params.spillId!, content }
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw new HttpError(400, err instanceof Error ? err.message : String(err))
    }
  })

  // 41：空间配置整包导出与 dry-run / 应用导入
  add('POST', '/api/space/export', async ({ stores, request }) => {
    requireRole(stores, actor(request, stores), 'maintainer', 'space.export')
    try {
      return await exportSpacePack(stores)
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err))
    }
  })
  add('POST', '/api/space/import', async ({ stores, request }) => {
    requireRole(stores, actor(request, stores), 'owner', 'space.import')
    const input = await body(request)
    const bundle = input.bundle as SpacePackBundle | undefined
    if (!bundle?.manifest || !bundle.contents) throw new HttpError(400, '缺少有效的空间移植包 bundle')
    try {
      return await importSpacePack(stores.projectDir, bundle, {
        dryRun: input.dryRun !== false,
        strategy: input.strategy === 'overwrite' ? 'overwrite' : 'skip',
      })
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err))
    }
  })
}
