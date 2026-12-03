import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { CredentialProvider, ResolvedCredential } from '../interfaces.js'
import type { ActionPolicyRule, ExternalConnectionConfig, GatewayActionPolicy } from '../types.js'
import { resolveSecret } from '../secrets/index.js'
import { withFileLock } from '../store/file-lock.js'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { matchGlob } from '../util/glob.js'

function rulesFile(meshonalDir: string): string {
  return join(meshonalDir, 'governance', 'rules.json')
}

export async function listActionRules(meshonalDir: string, opts: { activeOnly?: boolean; now?: number } = {}): Promise<ActionPolicyRule[]> {
  const data = await readJsonFile<{ rules: ActionPolicyRule[] }>(rulesFile(meshonalDir))
  const list = Array.isArray(data?.rules) ? data.rules : []
  if (!opts.activeOnly) return list
  const now = opts.now ?? Date.now()
  return list.filter((r) => !r.revokedAt && (!r.expiresAt || Date.parse(r.expiresAt) > now))
}

export async function saveActionRule(
  meshonalDir: string,
  input: Omit<ActionPolicyRule, 'id' | 'createdAt' | 'revokedAt'>,
): Promise<ActionPolicyRule> {
  const file = rulesFile(meshonalDir)
  await mkdir(join(meshonalDir, 'governance'), { recursive: true })
  return withFileLock(file, async () => {
    const existing = await listActionRules(meshonalDir)
    const rule: ActionPolicyRule = { ...input, id: `rule_${randomUUID().slice(0, 10)}`, createdAt: new Date().toISOString() }
    await writeFileAtomic(file, `${JSON.stringify({ rules: [...existing, rule] }, null, 2)}\n`)
    return rule
  })
}

export async function revokeActionRule(meshonalDir: string, ruleId: string, owner: { spaceId: string; memberId: string }): Promise<ActionPolicyRule | undefined> {
  const file = rulesFile(meshonalDir)
  return withFileLock(file, async () => {
    const existing = await listActionRules(meshonalDir)
    const target = existing.find(r => r.id === ruleId && r.spaceId === owner.spaceId && r.memberId === owner.memberId)
    if (!target) return undefined
    target.revokedAt = new Date().toISOString()
    await writeFileAtomic(file, `${JSON.stringify({ rules: existing }, null, 2)}\n`)
    return target
  })
}

function resolveBasePolicy(conn: ExternalConnectionConfig, action: string): GatewayActionPolicy {
  if (conn.actionPolicies[action]) return conn.actionPolicies[action]!
  for (const [pattern, pol] of Object.entries(conn.actionPolicies)) {
    if (matchGlob(pattern, action)) return pol
  }
  return /^(read|get|list|search|query|view)/i.test(action) ? 'allow' : 'ask'
}

export interface GatewayAuthResult {
  decision: 'allow' | 'ask' | 'deny'
  reason?: string
  matchedRuleId?: string
  credential?: ResolvedCredential
  responsibleUser: string
  credentialSource?: 'personal' | 'shared'
}

/**
 * 外部连接与 MCP 网关三级正交权限与个人身份归因引擎（docs/design/41 §3.2）：
 * 1) Agent 角色资格校验；
 * 2) 动作策略（allow / ask / deny）+ 成员已保存的可撤销规则覆盖；
 * 3) 个人账号归因：personal_required 严格 fail-closed，绝不偷偷借用他人或 Owner 凭据。
 */
export async function authorizeConnectionAction(input: {
  meshonalDir: string
  spaceId: string
  connection: ExternalConnectionConfig
  responsibleUser: string
  role: string
  action: string
  resource?: string
  vault: CredentialProvider
  sharedSecretLookup?: (name: string) => string | undefined
}): Promise<GatewayAuthResult> {
  const { connection, responsibleUser, role, action } = input

  // 第一关：Agent 角色资格
  if (!connection.allowedRoles.includes('*') && !connection.allowedRoles.includes(role)) {
    return { decision: 'deny', responsibleUser, reason: `角色 ${role} 无权访问外部连接 ${connection.id}` }
  }

  // 第二关：动作策略 + 已保存的可撤销规则
  const basePolicy = resolveBasePolicy(connection, action)
  if (basePolicy === 'deny') {
    return { decision: 'deny', responsibleUser, reason: `连接 ${connection.id} 策略禁止动作 ${action}` }
  }

  let effectiveDecision: 'allow' | 'ask' | 'deny' = basePolicy
  let matchedRuleId: string | undefined
  if (basePolicy === 'ask') {
    const activeRules = await listActionRules(input.meshonalDir, { activeOnly: true })
    const matches = activeRules.filter(
      (r) =>
        r.spaceId === input.spaceId &&
        r.memberId === responsibleUser &&
        (r.role === role || r.role === '*') &&
        r.connectionId === connection.id &&
        matchGlob(r.action, action) &&
        (!r.resourceGlob || (input.resource !== undefined && matchGlob(r.resourceGlob, input.resource))),
    )
    const matched = matches.find(rule => rule.decision === 'deny') ?? matches.at(-1)
    if (matched) {
      effectiveDecision = matched.decision
      matchedRuleId = matched.id
    }
  }
  if (effectiveDecision === 'deny') {
    return { decision: 'deny', responsibleUser, matchedRuleId, reason: '命中成员已保存的拒绝规则' }
  }

  // 第三关：个人身份凭据归因（Fail-Closed）
  const personal = connection.authMode === 'shared_service' ? undefined : await input.vault.resolve({ spaceId: input.spaceId, memberId: responsibleUser, connectionId: connection.id })
  if (personal) {
    return { decision: effectiveDecision, responsibleUser, matchedRuleId, credential: personal, credentialSource: 'personal' }
  }

  if (connection.authMode === 'personal_required') {
    return {
      decision: 'deny',
      responsibleUser,
      reason: `连接 ${connection.id} 要求使用发起人个人凭据；成员 ${responsibleUser} 尚未绑定有效个人 Token（Fail-Closed，绝不借用他人凭据）`,
    }
  }

  const sharedName = connection.sharedSecretEnv
  const sharedToken = sharedName ? (input.sharedSecretLookup ?? resolveSecret)(sharedName) : undefined
  if (!sharedToken) {
    return { decision: 'deny', responsibleUser, reason: `连接 ${connection.id} 未找到可用共享凭据 ${sharedName ?? ''}` }
  }

  return {
    decision: effectiveDecision,
    responsibleUser,
    matchedRuleId,
    credential: { kind: 'pat', token: sharedToken, accountLabel: 'shared-service' },
    credentialSource: 'shared',
  }
}
