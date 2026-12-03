import type { ArtifactDiffLine, ArtifactDiffResponse } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import { listArtifactHistory } from '../store/fs-workspace.js'
import { assertArtifactPath, assertRequirementId } from '../store/paths.js'
import { verifyArtifactAnchor } from '../review/anchor.js'

/** 轻量 LCS 行级 Diff：面向存放区 Markdown/JSON/文本产物（几千行以内快速计算）。 */
export function computeLineDiff(before: string, after: string): { lines: ArtifactDiffLine[]; added: number; removed: number } {
  const x = before === '' ? [] : before.replace(/\r\n/g, '\n').split('\n')
  const y = after === '' ? [] : after.replace(/\r\n/g, '\n').split('\n')
  let p = 0
  while (p < x.length && p < y.length && x[p] === y[p]) p++
  let s = 0
  while (s < x.length - p && s < y.length - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++
  const xm = x.slice(p, x.length - s)
  const ym = y.slice(p, y.length - s)

  const lines: ArtifactDiffLine[] = []
  for (let k = 0; k < p; k++) lines.push({ kind: 'context', oldLine: k + 1, newLine: k + 1, text: x[k]! })

  let added = 0
  let removed = 0
  // 超大文件（> 4000 行中间段）退化为块替换，防止 O(M*N) 内存爆掉
  if (xm.length * ym.length > 4_000_000) {
    for (let i = 0; i < xm.length; i++) {
      lines.push({ kind: 'del', oldLine: p + i + 1, text: xm[i]! })
      removed++
    }
    for (let j = 0; j < ym.length; j++) {
      lines.push({ kind: 'add', newLine: p + j + 1, text: ym[j]! })
      added++
    }
  } else {
    const dp = Array.from({ length: xm.length + 1 }, () => new Uint32Array(ym.length + 1))
    for (let i = xm.length - 1; i >= 0; i--) {
      for (let j = ym.length - 1; j >= 0; j--) {
        dp[i]![j] = xm[i] === ym[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < xm.length || j < ym.length) {
      if (i < xm.length && j < ym.length && xm[i] === ym[j]) {
        lines.push({ kind: 'context', oldLine: p + ++i, newLine: p + ++j, text: xm[i - 1]! })
      } else if (j < ym.length && (i >= xm.length || dp[i]![j + 1]! > dp[i + 1]![j]!)) {
        lines.push({ kind: 'add', newLine: p + ++j, text: ym[j - 1]! })
        added++
      } else {
        lines.push({ kind: 'del', oldLine: p + ++i, text: xm[i - 1]! })
        removed++
      }
    }
  }

  for (let k = 0; k < s; k++) {
    lines.push({ kind: 'context', oldLine: x.length - s + k + 1, newLine: y.length - s + k + 1, text: x[x.length - s + k]! })
  }
  return { lines, added, removed }
}

/**
 * 计算公共存放区产物两个版本之间的语义行级 Diff，并联动核验历史批注在目标版本中的新鲜度。
 * 缺省 toVersion 取最新版，缺省 fromVersion 取上一版（或最近的 final/被批注版本）。
 */
export async function artifactDiff(
  stores: ProjectStores,
  requirementId: string,
  rawPath: string,
  fromVersion?: number,
  toVersion?: number,
): Promise<ArtifactDiffResponse> {
  const rid = assertRequirementId(requirementId)
  const path = assertArtifactPath(rawPath)
  const record = (await listArtifactHistory(stores, rid)).find((r) => r.path === path)
  if (!record || record.versions.length === 0) throw new Error(`产物不存在：${path}`)

  const latestVer = record.versions[record.versions.length - 1]!.version
  const to = toVersion ?? latestVer
  if (!record.versions.some((v) => v.version === to)) throw new Error(`目标版本不存在：${path}@v${to}`)

  const comments = await stores.workspaces.listComments(rid, path)
  let from = fromVersion
  if (from === undefined) {
    if (record.final && record.final.version < to) {
      from = record.final.version
    } else {
      const commentedPrev = [...comments].reverse().find((c) => c.version < to)?.version
      const prevVer = [...record.versions].reverse().find((v) => v.version < to)?.version
      from = commentedPrev ?? prevVer ?? to
    }
  }
  if (!record.versions.some((v) => v.version === from)) throw new Error(`基准版本不存在：${path}@v${from}`)

  const [beforeBuf, afterBuf] = await Promise.all([
    stores.workspaces.readArtifact({ workspace: rid, path, version: from }),
    stores.workspaces.readArtifact({ workspace: rid, path, version: to }),
  ])
  const before = beforeBuf ? beforeBuf.toString('utf8') : ''
  const after = afterBuf ? afterBuf.toString('utf8') : ''
  const { lines, added, removed } = computeLineDiff(before, after)

  const annotations = comments.map((comment) => {
    const verified = verifyArtifactAnchor(comment.anchor, after)
    return {
      comment,
      status: verified.status,
      ...(verified.relocatedLine !== undefined ? { relocatedLine: verified.relocatedLine } : {}),
    }
  })

  return { path, fromVersion: from, toVersion: to, lines, added, removed, annotations }
}
