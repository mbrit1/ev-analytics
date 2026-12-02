import { describe, expect, it } from 'vitest'

import { findMissingStartupModules, type StartupChunk } from './startup-module-guard'

/** Verifies the production entry guard follows static imports only. */
describe('startup module guard', () => {
  it('finds protected source modules across the entry and its static dependencies', () => {
    // Arrange
    const chunks: StartupChunk[] = [
      { fileName: 'entry.js', imports: ['shared.js'], moduleIds: ['/repo/src/TariffList.tsx'] },
      { fileName: 'shared.js', imports: ['entry.js', 'external'], moduleIds: ['\\repo\\src\\syncEngine.ts'] },
      { fileName: 'async.js', imports: [], moduleIds: ['/repo/src/TariffForm.tsx'] },
    ]

    // Act
    const missing = findMissingStartupModules(chunks, 'entry.js', [
      '/repo/src/TariffList.tsx', '/repo/src/TariffForm.tsx', '/repo/src/syncEngine.ts',
    ])

    // Assert
    expect(missing).toEqual(['/repo/src/TariffForm.tsx'])
  })
})
