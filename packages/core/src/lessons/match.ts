import { globsOverlap } from '../util/glob.js'
import type { Lesson } from '../types.js'
import type { LessonRecall } from '../interfaces.js'

export const pathsIntersect = globsOverlap

export function matches(lesson: Lesson, input: Parameters<LessonRecall['recall']>[0]): boolean {
  const { roles, paths, signatures, categories, preventive } = lesson.trigger
  const feedback = input.feedback ?? ''
  const roleOk = !roles?.length || (!!input.role && roles.includes(input.role))
  const pathOk = !paths?.length || paths.some((path) => input.paths.some((other) => pathsIntersect(path, other)))
  if (!roleOk || !pathOk) return false
  // 预防性经验在首轮无报错反馈时即可召回，打破「只有报错才召回、只有首轮才计分」的自晋升死锁。
  if (preventive && !feedback.trim()) return true
  return (!signatures?.length || signatures.some((signature) => {
    try {
      const pattern = new RegExp(signature, 'i')
      return pattern.test(feedback) || pattern.test(feedback.replace(/\s+/g, ' '))
    } catch { return false }
  }))
    && (!categories?.length || categories.some((category) => feedback.toLowerCase().includes(category)))
}
