import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { GateEditSummary, RunId } from '../types.js'
import { STRONG_GATE_EDITS, summarizeGateEdits, type GateEditFinding } from '../engine/gate-edit.js'
import { isEnoent, readJsonFile } from '../store/fs-utils.js'
import { runDir } from '../store/paths.js'

/** 一次运行里各节点最近一次改动扫描的合计；没有命中时返回 undefined。 */
export async function runGateEdits(stores: Pick<ProjectStores, 'meshonalDir'>, runId: RunId): Promise<GateEditSummary | undefined> {
  const dir = join(runDir(stores.meshonalDir, runId), 'gate-edit')
  let names: string[]
  try { names = await readdir(dir, { recursive: true }) } catch (error) { if (isEnoent(error)) return undefined; throw error }
  const saved = await Promise.all(names.filter((name) => name.endsWith('.json')).map((name) => readJsonFile<{ findings: GateEditFinding[] }>(join(dir, name))))
  const findings = saved.flatMap((item) => item?.findings ?? [])
  if (!findings.length) return undefined
  return { total: findings.length, strong: findings.filter((finding) => STRONG_GATE_EDITS.has(finding.rule)).length, text: summarizeGateEdits(findings) }
}
