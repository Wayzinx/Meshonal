import { RuntimeConflictError } from '../../../api/source-m6'

export class ProviderPartialSaveError extends Error {
  readonly conflict: boolean
  constructor(readonly keyName: string, cause: unknown) {
    super(`本机密钥 ${keyName} 已更新，但 Provider 配置没有确认保存成功。请保留草稿，重新载入核对最新配置后再决定是否重试；不要删除密钥来回滚。`)
    this.name = 'ProviderPartialSaveError'
    this.conflict = cause instanceof RuntimeConflictError
  }
}

/** 两个独立接口无法承诺原子性：已写密钥的失败必须明确告知，重试不重复写。 */
export async function saveProviderUpdate({ keyName, secretSaved, writeSecret, saveConfig, onSecretSaved, preflight }: {
  preflight?: () => Promise<void>
  keyName?: string
  secretSaved: boolean
  writeSecret?: () => Promise<unknown>
  saveConfig: () => Promise<unknown>
  onSecretSaved: () => void
}): Promise<void> {
  let written = secretSaved
  if (preflight) {
    try { await preflight() }
    catch (e) { if (written && keyName) throw new ProviderPartialSaveError(keyName, e); throw e }
  }
  if (writeSecret && !written) {
    await writeSecret()
    written = true
    onSecretSaved()
  }
  try {
    await saveConfig()
  } catch (e) {
    if (written && keyName) throw new ProviderPartialSaveError(keyName, e)
    throw e
  }
}
