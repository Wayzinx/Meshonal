import { authorizeConnectionAction, EncryptedMemberVault, type ProjectStores } from '@meshonal/core'
import { spaceId } from './space.js'

interface ConnectionUse {
  id: string
  kind?: string
  action: string
  responsibleUser: string
  role: string
  resource?: string
}

export async function connectionCredential(stores: ProjectStores, use: ConnectionUse) {
  const configured = stores.config.connections ?? []
  const exact = configured.find(item => item.id === use.id)
  const alternatives = use.kind ? configured.filter(item => item.kind === use.kind) : []
  if (!exact && alternatives.length > 1) throw new Error('存在多个同类外部连接，需先明确绑定后再外发')
  const connection = exact ?? alternatives[0]
  if (!connection) return undefined
  const verdict = await authorizeConnectionAction({ ...use, connection, meshonalDir: stores.meshonalDir, spaceId: spaceId(stores), vault: new EncryptedMemberVault() })
  if (verdict.decision !== 'allow' || !verdict.credential) {
    throw Object.assign(new Error(verdict.reason ?? '外部连接需要成员授权，未执行外发'), { retryable: false })
  }
  return { connection, credential: verdict.credential, source: verdict.credentialSource }
}

export async function requireServiceConnection(stores: ProjectStores, use: ConnectionUse, activeCredential: string | undefined): Promise<void> {
  const selected = await connectionCredential(stores, use)
  if (selected && (selected.source !== 'shared' || selected.credential.token !== activeCredential)) {
    throw Object.assign(new Error('此渠道不能使用获授权的凭据，未回退到机器人身份'), { retryable: false })
  }
}
