import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { GuidedReviewChapter, GuidedReviewGuide } from '../types.js'
import { extractJsonBlock } from '../util/json-block.js'
import { sha256 } from '../util/hash.js'
import { readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { nodeDiff } from '../insights/node-diff.js'
import { validateSchema } from '../engine/schema.js'

interface ParsedPatchFile {
  path: string
  hunks: Array<{ startLine: number; endLine: number; added: number; removed: number }>
}

const GUIDE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['overview', 'chapters'],
  additionalProperties: false,
  properties: {
    overview: { type: 'string', minLength: 1 },
    chapters: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'order', 'tier', 'title', 'summary', 'hunks'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1 },
          order: { type: 'integer', minimum: 1 },
          tier: { enum: ['core', 'effects', 'glue'] },
          title: { type: 'string', minLength: 1 },
          summary: { type: 'string', minLength: 1 },
          hunks: {
            type: 'array',
            items: {
              type: 'object',
              required: ['path', 'startLine', 'endLine'],
              additionalProperties: false,
              properties: {
                path: { type: 'string', minLength: 1 },
                startLine: { type: 'integer', minimum: 1 },
                endLine: { type: 'integer', minimum: 1 },
                note: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
}

/** 从统一 patch 解析每个改动文件及其 hunk 行范围。 */
export function parsePatchFiles(patch: string): ParsedPatchFile[] {
  const files: ParsedPatchFile[] = []
  for (const part of patch.split(/^(?=--- (?:a\/)?)/m)) {
    const header = /^--- (?:a\/)?(.+)\n\+\+\+ (?:b\/)?(.+)\n/.exec(part)
    if (!header) continue
    const filePath = header[2] === '/dev/null' ? header[1]! : header[2]!
    const hunks: ParsedPatchFile['hunks'] = []
    let current: ParsedPatchFile['hunks'][number] | undefined
    for (const line of part.split('\n')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (m) {
        const startLine = Math.max(1, Number(m[1]))
        const count = m[2] !== undefined ? Math.max(1, Number(m[2])) : 1
        current = { startLine, endLine: startLine + count - 1, added: 0, removed: 0 }
        hunks.push(current)
      } else if (current) {
        if (line.startsWith('+') && !line.startsWith('+++')) current.added++
        else if (line.startsWith('-') && !line.startsWith('---')) current.removed++
      }
    }
    if (hunks.length === 0) hunks.push({ startLine: 1, endLine: 1, added: 0, removed: 0 })
    files.push({ path: filePath, hunks })
  }
  return files
}

function classifyFileTier(filePath: string): 'core' | 'effects' | 'glue' {
  const lower = filePath.toLowerCase()
  if (/(^|\/)(test|tests|__tests__|fixtures|mocks)\/|\.(test|spec|snap)\.|package(-lock)?\.json$|tsconfig|eslint|prettier|\.css$|\.md$/.test(lower)) {
    return 'glue'
  }
  if (/(types|interfaces|api|schema|routes|client|config|index)\.[tj]sx?$/.test(lower)) {
    return 'effects'
  }
  return 'core'
}

/** 确定性分组：离线或未提供只读模型时按 核心逻辑 -> 契约/调用方 -> 胶水/测试 分章。 */
export function heuristicGuidedReview(patch: string, patchSha: string): GuidedReviewGuide {
  const files = parsePatchFiles(patch)
  const buckets: Record<'core' | 'effects' | 'glue', ParsedPatchFile[]> = { core: [], effects: [], glue: [] }
  for (const f of files) buckets[classifyFileTier(f.path)].push(f)

  const meta: Array<{ tier: 'core' | 'effects' | 'glue'; id: string; title: string; summary: string }> = [
    { tier: 'core', id: 'ch-core', title: '核心逻辑变更', summary: '优先核对主业务实现、状态机转换与边界条件处理。' },
    { tier: 'effects', id: 'ch-effects', title: '契约、路由与调用影响面', summary: '核对类型协议、服务端接口与上下游调用兼容性。' },
    { tier: 'glue', id: 'ch-glue', title: '测试、配置与样板更新', summary: '确认测试用例覆盖核心分支且无弱化断言或冗余配置改动。' },
  ]

  const chapters: GuidedReviewChapter[] = []
  let order = 1
  for (const item of meta) {
    const group = buckets[item.tier]
    if (group.length === 0) continue
    chapters.push({
      id: item.id,
      order: order++,
      tier: item.tier,
      title: `${item.title}（${group.length} 个文件）`,
      summary: item.summary,
      hunks: group.flatMap((f) =>
        f.hunks.map((h) => ({
          path: f.path,
          startLine: h.startLine,
          endLine: h.endLine,
          note: `+${h.added} -${h.removed}`,
        })),
      ),
    })
  }

  return {
    patchSha256: patchSha,
    generatedAt: new Date().toISOString(),
    model: 'heuristic',
    overview: `共涉及 ${files.length} 个文件，已按“核心逻辑 → 影响面 → 测试与胶水”编排为 ${chapters.length} 个审阅章节。`,
    chapters,
    uncoveredFiles: [],
  }
}

/**
 * 防遗漏确定性补全（docs/design/37 §3.3）：无论模型给出何种分章，逐个核对原始 patch 的每个文件；
 * 任何遗漏文件强制追加末章，确保导读绝不隐藏任何改动。
 */
export function ensureFullPatchCoverage(guide: GuidedReviewGuide, patch: string): GuidedReviewGuide {
  const files = parsePatchFiles(patch)
  const covered = new Set(guide.chapters.flatMap((ch) => ch.hunks.map((h) => h.path)))
  const uncovered = files.filter((f) => !covered.has(f.path))
  if (uncovered.length === 0) return { ...guide, uncoveredFiles: [] }

  const nextOrder = guide.chapters.reduce((max, ch) => Math.max(max, ch.order), 0) + 1
  const extra: GuidedReviewChapter = {
    id: 'ch-uncovered',
    order: nextOrder,
    tier: 'glue',
    title: `其他改动（未归类，${uncovered.length} 个文件）`,
    summary: '以下文件未被导读模型归入前序章节，已由系统确定性补全以确保审阅零遗漏。',
    hunks: uncovered.flatMap((f) => f.hunks.map((h) => ({ path: f.path, startLine: h.startLine, endLine: h.endLine }))),
  }
  return {
    ...guide,
    chapters: [...guide.chapters, extra],
    uncoveredFiles: uncovered.map((f) => f.path),
  }
}

export interface GuidedReviewOptions {
  /** 可选只读模型回调：仅输入 diff 文本，严禁写工具；未提供时走确定性分章。 */
  modelCall?: (prompt: string) => Promise<{ text: string; model?: string }>
  force?: boolean
}

export async function generateGuidedReview(
  stores: ProjectStores,
  runId: string,
  nodeId: string,
  options: GuidedReviewOptions = {},
): Promise<GuidedReviewGuide> {
  const { patch } = await nodeDiff(stores, runId, nodeId)
  const patchSha = sha256(patch)
  const safeNode = nodeId.replace(/[^a-zA-Z0-9._-]+/g, '_')
  const cacheDir = join(stores.meshonalDir, 'runs', runId, 'guides')
  const cacheFile = join(cacheDir, `${safeNode}-${patchSha.slice(0, 12)}.json`)

  if (!options.force) {
    const cached = await readJsonFile<GuidedReviewGuide>(cacheFile)
    if (cached && cached.patchSha256 === patchSha) return cached
  }

  let guide: GuidedReviewGuide
  if (options.modelCall && patch.trim()) {
    const prompt = [
      '你是只读代码评审导读助手。请将下面的统一 git diff 按审阅优先级编排为 2–6 个逻辑章节（core 核心逻辑 -> effects 契约/影响面 -> glue 测试与胶水）。',
      '只返回 JSON：{"overview":"...","chapters":[{"id":"ch-1","order":1,"tier":"core","title":"...","summary":"<=120字","hunks":[{"path":"...","startLine":1,"endLine":20,"note":"..."}]}]}',
      '',
      patch.slice(0, 48_000),
    ].join('\n')
    try {
      const res = await options.modelCall(prompt)
      const parsed = (extractJsonBlock(res.text) ?? JSON.parse(res.text)) as Pick<GuidedReviewGuide, 'overview' | 'chapters'>
      validateSchema(parsed, GUIDE_SCHEMA)
      guide = ensureFullPatchCoverage(
        {
          patchSha256: patchSha,
          generatedAt: new Date().toISOString(),
          model: res.model ?? 'custom',
          overview: parsed.overview,
          chapters: [...parsed.chapters].sort((a, b) => a.order - b.order),
          uncoveredFiles: [],
        },
        patch,
      )
    } catch {
      guide = heuristicGuidedReview(patch, patchSha)
    }
  } else {
    guide = heuristicGuidedReview(patch, patchSha)
  }

  await mkdir(cacheDir, { recursive: true })
  await writeFileAtomic(cacheFile, `${JSON.stringify(guide, null, 2)}\n`)
  return guide
}
