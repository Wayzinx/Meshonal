import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject, openProject } from '../store/project.js'
import { artifactDiff, computeLineDiff } from '../insights/artifact-diff.js'
import { formatAnnotationFeedback, verifyArtifactAnchor, verifyDiffAnchor } from './anchor.js'
import { submitAnnotationBatch } from './annotations.js'
import { ensureFullPatchCoverage, heuristicGuidedReview, parsePatchFiles } from './guided-review.js'
import { sha256 } from '../util/hash.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('docs/design/37 统一锚点、修订对比与章节导读', () => {
  it('机械核验文档锚点：精确命中、行号漂移重定位、原文修改标 outdated', () => {
    const v1 = ['# PRD', '超时默认 30s', '重试上限 3 次', '支持导出 CSV'].join('\n')
    const anchor = {
      scope: 'artifact' as const,
      path: 'spec/spec.md',
      version: 1,
      startLine: 2,
      endLine: 2,
      quote: '超时默认 30s',
      prefix: '# PRD\n',
      suffix: '\n重试上限 3 次',
    }
    expect(verifyArtifactAnchor(anchor, v1)).toEqual({ status: 'valid', relocatedLine: 2, relocatedEndLine: 2 })

    const v2Moved = ['# PRD', '', '背景说明', '超时默认 30s', '重试上限 3 次'].join('\n')
    expect(verifyArtifactAnchor(anchor, v2Moved)).toEqual({ status: 'relocated', relocatedLine: 4, relocatedEndLine: 4 })

    const v3Edited = ['# PRD', '超时默认 5s', '重试上限 3 次'].join('\n')
    expect(verifyArtifactAnchor(anchor, v3Edited)).toEqual({ status: 'outdated' })
  })

  it('机械核验代码 diff 锚点', () => {
    const patch = [
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -1,3 +1,4 @@',
      ' export function login() {',
      '+  const timeoutMs = 5000',
      '   return true',
      ' }',
    ].join('\n')
    expect(
      verifyDiffAnchor({ scope: 'diff', path: 'src/auth.ts', side: 'new', startLine: 2, quote: 'const timeoutMs = 5000' }, patch).status,
    ).toBe('valid')
    expect(
      verifyDiffAnchor({ scope: 'diff', path: 'src/auth.ts', side: 'new', startLine: 2, quote: 'const timeoutMs = 9999' }, patch).status,
    ).toBe('outdated')
  })

  it('产物修订 Diff 自动计算行级变化并核验历史批注新鲜度', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-d37-'))
    dirs.push(root)
    await initProject(root, { name: 'd37-test' })
    const stores = await openProject(root)
    const req = await stores.workspaces.createRequirement({ id: 'REQ-37', title: '行内批注测试' })
    const human = { type: 'human' as const, id: 'alice' }

    await stores.workspaces.writeArtifact({
      ref: { workspace: req.id, path: 'spec/spec.md' },
      content: '第一行\n旧超时 30s\n保留行',
      kind: 'spec',
      author: human,
      reason: 'v1',
    })
    const batch = await submitAnnotationBatch(
      stores,
      {
        requirementId: req.id,
        summary: '请收紧超时',
        items: [
          {
            path: 'spec/spec.md',
            version: 1,
            kind: 'replace',
            body: '超时太长',
            replacement: '新超时 5s',
            severity: 'major',
            anchor: { scope: 'artifact', path: 'spec/spec.md', version: 1, startLine: 2, endLine: 2, quote: '旧超时 30s' },
          },
        ],
        target: { kind: 'lead' },
      },
      human,
    )
    expect(batch.comments).toHaveLength(1)
    expect(batch.comments[0]!.anchorStatus).toBe('valid')
    expect(batch.feedbackPrompt).toContain('替换建议')
    expect(batch.feedbackPrompt).toContain('新超时 5s')
    expect((await stores.chat.list(req.id)).some((m) => m.text.includes(batch.batchId))).toBe(true)

    await stores.workspaces.writeArtifact({
      ref: { workspace: req.id, path: 'spec/spec.md' },
      content: '第一行\n新超时 5s\n保留行',
      kind: 'spec',
      author: human,
      reason: 'v2',
    })
    const diff = await artifactDiff(stores, req.id, 'spec/spec.md')
    expect(diff.fromVersion).toBe(1)
    expect(diff.toVersion).toBe(2)
    expect(diff.added).toBe(1)
    expect(diff.removed).toBe(1)
    expect(diff.annotations[0]!.status).toBe('outdated')
    expect(computeLineDiff('a\nb', 'a\nc').lines.map((l) => l.kind)).toEqual(['context', 'del', 'add'])
  })

  it('Guided Review 按层级分章且确定性补全模型遗漏文件', () => {
    const patch = [
      '--- a/src/engine/scheduler.ts',
      '+++ b/src/engine/scheduler.ts',
      '@@ -10,2 +10,4 @@',
      ' run()',
      '+checkQuota()',
      '--- a/src/types.ts',
      '+++ b/src/types.ts',
      '@@ -1,1 +1,2 @@',
      '+export type X = 1',
      '--- a/src/engine/scheduler.test.ts',
      '+++ b/src/engine/scheduler.test.ts',
      '@@ -1,1 +1,2 @@',
      '+it("ok", () => {})',
    ].join('\n')
    expect(parsePatchFiles(patch)).toHaveLength(3)
    const guide = heuristicGuidedReview(patch, sha256(patch))
    expect(guide.chapters.map((c) => c.tier)).toEqual(['core', 'effects', 'glue'])
    expect(guide.uncoveredFiles).toEqual([])

    const partial = ensureFullPatchCoverage(
      { ...guide, chapters: [guide.chapters[0]!] },
      patch,
    )
    expect(partial.uncoveredFiles).toEqual(['src/types.ts', 'src/engine/scheduler.test.ts'])
    expect(partial.chapters.at(-1)!.id).toBe('ch-uncovered')

    const text = formatAnnotationFeedback([
      {
        id: 'c1',
        path: 'spec/spec.md',
        version: 1,
        author: { type: 'human', id: 'u1' },
        body: '删除多余段落',
        kind: 'redline',
        createdAt: new Date().toISOString(),
        anchor: { scope: 'artifact', path: 'spec/spec.md', startLine: 5, quote: '冗余说明' },
      },
    ])
    expect(text).toContain('红线删除')
    expect(text).toContain('L5')
  })
})
