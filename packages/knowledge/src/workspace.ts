import { join } from 'node:path'
import type { KnowledgeSource } from '@meshonal/core'
import { directoryEntries, markdownPages, rankMarkdown } from './markdown.js'

export function createWorkspaceSource({ meshonalDir }: { meshonalDir: string }): KnowledgeSource {
  return {
    id: 'workspace',
    kind: 'workspace',
    intents: ['business', 'history'],
    describe: () =>
      `过往需求：${meshonalDir}/workspaces；检索 spec、decisions、reports 中的 Markdown。`,
    query: async (query2) => {
      const roots = await directoryEntries(meshonalDir)
      if (!roots.some((entry) => entry.name === 'workspaces' && !entry.isSymbolicLink())) return []
      const root = join(meshonalDir, 'workspaces')
      const pages = []
      for (const requirement of await directoryEntries(root)) {
        if (!requirement.isDirectory()) continue
        const requirementDir = join(root, requirement.name)
        const entries = await directoryEntries(requirementDir)
        for (const directory of ['spec', 'decisions', 'reports']) {
          if (!entries.some((entry) => entry.name === directory && !entry.isSymbolicLink()))
            continue
          pages.push(...(await markdownPages(join(requirementDir, directory), root)))
        }
      }
      return rankMarkdown(pages, query2, 'workspace')
    },
  }
}
