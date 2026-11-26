import { describe, expect, it, vi } from 'vitest'
import { RuntimeConflictError } from '../../../api/source-m6'
import { ProviderPartialSaveError, saveProviderUpdate } from './provider-save'

describe('Provider 配置与密钥部分保存', () => {
  it.each([new RuntimeConflictError(), new Error('400'), new Error('500')])('密钥已写、配置失败时明确部分成功（%s）', async (failure) => {
    const order: string[] = []
    const onSecretSaved = vi.fn()
    const promise = saveProviderUpdate({ keyName: 'QA_KEY', secretSaved: false, writeSecret: async () => { order.push('secret') }, saveConfig: async () => { order.push('config'); throw failure }, onSecretSaved })
    await expect(promise).rejects.toMatchObject({ name: 'ProviderPartialSaveError', keyName: 'QA_KEY', conflict: failure instanceof RuntimeConflictError })
    expect(order).toEqual(['secret', 'config'])
    expect(onSecretSaved).toHaveBeenCalledOnce()
  })
  it('重试相同草稿不重复写已成功的密钥，失败仍提示部分成功', async () => {
    const writeSecret = vi.fn()
    await expect(saveProviderUpdate({ keyName: 'QA_KEY', secretSaved: true, writeSecret, saveConfig: async () => { throw new Error('500') }, onSecretSaved: vi.fn() })).rejects.toBeInstanceOf(ProviderPartialSaveError)
    expect(writeSecret).not.toHaveBeenCalled()
  })
  it('密钥请求失败时不提交配置、不假称密钥已写', async () => {
    const saveConfig = vi.fn()
    const onSecretSaved = vi.fn()
    await expect(saveProviderUpdate({ keyName: 'QA_KEY', secretSaved: false, writeSecret: async () => { throw new Error('network') }, saveConfig, onSecretSaved })).rejects.toThrow('network')
    expect(saveConfig).not.toHaveBeenCalled()
    expect(onSecretSaved).not.toHaveBeenCalled()
  })
  it('已知基线过期时先拦截，不写密钥、不提交配置', async () => {
    const writeSecret = vi.fn()
    const saveConfig = vi.fn()
    await expect(saveProviderUpdate({ keyName: 'QA_KEY', secretSaved: false, preflight: async () => { throw new RuntimeConflictError() }, writeSecret, saveConfig, onSecretSaved: vi.fn() })).rejects.toBeInstanceOf(RuntimeConflictError)
    expect(writeSecret).not.toHaveBeenCalled()
    expect(saveConfig).not.toHaveBeenCalled()
  })
  it('无密钥更新的失败保持原冲突类型，成功完成两步', async () => {
    const error = new RuntimeConflictError()
    await expect(saveProviderUpdate({ secretSaved: false, saveConfig: async () => { throw error }, onSecretSaved: vi.fn() })).rejects.toBe(error)
    await expect(saveProviderUpdate({ keyName: 'QA_KEY', secretSaved: false, writeSecret: async () => {}, saveConfig: async () => {}, onSecretSaved: vi.fn() })).resolves.toBeUndefined()
  })
})
