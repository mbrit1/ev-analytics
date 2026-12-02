/** Browser chunk metadata used to check the static startup graph. */
export interface StartupChunk {
  fileName: string
  imports: readonly string[]
  moduleIds: readonly string[]
}

/** Returns protected sources absent from the entry's transitive static imports. */
export function findMissingStartupModules(
  chunks: readonly StartupChunk[],
  entryFile: string,
  protectedSources: readonly string[],
): string[] {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))
  const visited = new Set<string>()
  const startupSources = new Set<string>()
  const pending = [entryFile]

  while (pending.length) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    visited.add(file)

    const chunk = byName.get(file)
    if (!chunk) continue
    for (const id of chunk.moduleIds) startupSources.add(id.replaceAll('\\', '/'))
    pending.push(...chunk.imports)
  }

  return protectedSources.filter((source) => !startupSources.has(source.replaceAll('\\', '/')))
}
