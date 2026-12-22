import { expect, it } from 'vitest'
import { resolveTab } from './tab-groups'

it('旧链接里的八个页签都能落到四组里对应的内容', () => {
  const at = (tab: string) => [resolveTab(tab).group.id, resolveTab(tab).tab]
  expect(['artifacts', 'chat', 'reviews', 'runs', 'trace', 'metrics', 'defects', 'activity'].map(at)).toEqual([
    ['artifacts', 'artifacts'], ['chat', 'chat'], ['acceptance', 'reviews'], ['runs', 'runs'],
    ['acceptance', 'trace'], ['runs', 'metrics'], ['acceptance', 'defects'], ['runs', 'activity'],
  ])
})

it('没写或写错页签时回到产物', () => {
  expect(resolveTab(null).tab).toBe('artifacts')
  expect(resolveTab('nope')).toMatchObject({ tab: 'artifacts', group: { id: 'artifacts' } })
})
