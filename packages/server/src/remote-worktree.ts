import { execFile } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { assertArtifactPath, assertNoSymlinks, matchGlob } from '@meshonal/core'

const COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/

function git(cwd: string, args: string[], signal: AbortSignal | undefined, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', cwd, ...args], {
      signal, timeout: 15_000, maxBuffer: 1024 * 1024, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    }, (error, stdout) => error ? reject(new Error(`远端代码回流的 Git ${args[0]} 校验或执行失败`, { cause: error })) : resolve(stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

export async function remoteBase(cwd: string, signal?: AbortSignal): Promise<string> {
  const commit = (await git(cwd, ['rev-parse', '--verify', 'HEAD'], signal)).trim()
  if (!COMMIT.test(commit)) throw new Error('无法确定本地工作树的提交基线')
  return commit
}

export async function prepareRemotePatch(cwd: string, base: string, patch: string, writeScope: string[], signal?: AbortSignal): Promise<{ apply(): Promise<void>; undo(): Promise<void> }> {
  if (await remoteBase(cwd, signal) !== base) throw new Error('本地工作树基线已变化，拒绝写入远端改动')
  const args = ['apply', '--binary', '--whitespace=nowarn']
  const noop = async () => {}
  if (!patch) return { apply: noop, undo: noop }
  for (const [, mode] of patch.matchAll(/^(?:new file mode|new mode|old mode|deleted file mode|index [^\n ]+) ([0-9]{6})$/gm)) {
    if (mode !== '100644' && mode !== '100755') throw new Error('远端补丁只允许普通文件')
  }
  if (/^(?:rename|copy) (?:from|to) /m.test(patch)) throw new Error('远端补丁必须将移动表示为普通文件的增删')
  const entries = (await git(cwd, [...args, '--numstat', '-z'], signal, patch)).split('\0').filter(Boolean)
  if (!entries.length) throw new Error('远端补丁没有可校验的文件')
  for (const entry of entries) {
    const file = /^[-0-9]+\t[-0-9]+\t(.+)$/s.exec(entry)?.[1]
    if (!file || isAbsolute(file) || /(^|\/)\.(?:git|meshonal)(\/|$)/i.test(file) || !writeScope.some(scope => matchGlob(scope, assertArtifactPath(file)))) {
      throw new Error('远端补丁包含未授权的文件路径')
    }
    await assertNoSymlinks(cwd, join(cwd, file))
  }
  await git(cwd, [...args, '--check'], signal, patch)
  return {
    apply: async () => { await git(cwd, args, signal, patch) },
    undo: async () => { await git(cwd, [...args, '--reverse'], undefined, patch) },
  }
}
