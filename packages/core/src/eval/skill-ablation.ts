import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { SkillEvidenceLabel, SkillEvidenceStatus } from '../types.js'
import { isEnoent, readJsonFile, writeFileAtomic } from '../store/fs-utils.js'

export interface SkillAblationInput {
  skill: string
  evalRunId?: string
  baselinePassRate: number
  candidatePassRate: number
  baselineCostUsd?: number
  candidateCostUsd?: number
  samples: number
  isSafetySkill?: boolean
}

/**
 * 纯模型基线消融判定（docs/design/39 §3.3）：
 * 对比“无 Skill 纯模型基线”与“带 Skill 候选”的通过率差与成本增幅，打上实证状态标签。
 */
export function classifySkillEvidence(input: SkillAblationInput): SkillEvidenceStatus {
  const updatedAt = new Date().toISOString()
  if (input.samples <= 0) {
    return { skill: input.skill, status: 'untested', updatedAt, samples: 0, note: '尚无消融样本' }
  }
  const passDelta = Number((input.candidatePassRate - input.baselinePassRate).toFixed(4))
  const costDeltaRatio =
    input.baselineCostUsd && input.baselineCostUsd > 0 && input.candidateCostUsd !== undefined
      ? Number(((input.candidateCostUsd - input.baselineCostUsd) / input.baselineCostUsd).toFixed(4))
      : undefined

  let status: SkillEvidenceLabel
  let note: string
  if (input.isSafetySkill) {
    status = passDelta >= 0 ? 'safety' : 'hurts'
    note = passDelta >= 0 ? `安全守卫基线达标（Δ=${(passDelta * 100).toFixed(1)}pp）` : `安全守卫表现劣于基线（Δ=${(passDelta * 100).toFixed(1)}pp）`
  } else if (passDelta <= -0.05) {
    status = 'hurts'
    note = `通过率低于无 Skill 纯模型基线 ${(Math.abs(passDelta) * 100).toFixed(1)}pp，建议下线或重写`
  } else if (passDelta >= 0.05 && (costDeltaRatio === undefined || costDeltaRatio <= 1.5)) {
    status = 'helps'
    note = `相对纯模型基线提升 +${(passDelta * 100).toFixed(1)}pp`
  } else {
    status = 'no_diff'
    note =
      costDeltaRatio !== undefined && costDeltaRatio >= 0.25
        ? `无显著增益（Δ=${(passDelta * 100).toFixed(1)}pp）但成本增加 +${(costDeltaRatio * 100).toFixed(0)}%，建议精简或淘汰`
        : `与纯模型基线无显著差异（Δ=${(passDelta * 100).toFixed(1)}pp）`
  }

  return {
    skill: input.skill,
    status,
    updatedAt,
    ...(input.evalRunId ? { evalRunId: input.evalRunId } : {}),
    passDelta,
    ...(costDeltaRatio !== undefined ? { costDeltaRatio } : {}),
    samples: input.samples,
    note,
  }
}

export function skillEvidenceFile(skillsDir: string, skillName: string): string {
  return join(skillsDir, skillName, 'evals', 'status.json')
}

export async function saveSkillEvidence(skillsDir: string, status: SkillEvidenceStatus): Promise<void> {
  const file = skillEvidenceFile(skillsDir, status.skill)
  await mkdir(join(skillsDir, status.skill, 'evals'), { recursive: true })
  await writeFileAtomic(file, `${JSON.stringify(status, null, 2)}\n`)
}

export async function listSkillEvidence(skillsDir: string): Promise<SkillEvidenceStatus[]> {
  let dirs: string[]
  try {
    dirs = await readdir(skillsDir)
  } catch (err) {
    if (isEnoent(err)) return []
    throw err
  }
  const results: SkillEvidenceStatus[] = []
  for (const name of dirs) {
    if (name.startsWith('.')) continue
    const data = await readJsonFile<SkillEvidenceStatus>(skillEvidenceFile(skillsDir, name))
    if (data && typeof data.status === 'string') results.push(data)
  }
  return results
}
