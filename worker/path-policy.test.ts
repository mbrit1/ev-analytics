import { describe, expect, it } from 'vitest'

import { NAVIGATION_FALLBACK_DENYLIST, isExtensionlessAppPath } from './path-policy.mjs'

/** Verifies Workbox and Worker navigation path classification stay aligned. */
describe('navigation fallback path policy', () => {
  it('ignores query contents when classifying a page pathname', () => {
    // Arrange
    const pageUrls = ['/page?label=a.b', '/page?url=/x.js']

    // Act / Assert
    for (const url of pageUrls) {
      expect(NAVIGATION_FALLBACK_DENYLIST.test(url)).toBe(false)
      expect(isExtensionlessAppPath(new URL(url, 'https://app.example').pathname)).toBe(true)
    }
  })

  it('keeps exact protected asset roots denied when they have queries', () => {
    // Arrange
    const assetUrls = ['/assets?probe=1', '/icons?probe=1']

    // Act / Assert
    for (const url of assetUrls) {
      expect(NAVIGATION_FALLBACK_DENYLIST.test(url)).toBe(true)
      expect(isExtensionlessAppPath(new URL(url, 'https://app.example').pathname)).toBe(false)
    }
  })

  it('denies file-like paths but allows dotted query values', () => {
    // Arrange
    const fileUrls = ['/assets/app.js?x=1', '/icons/favicon.ico', '/page.js?tab=overview']

    // Act / Assert
    for (const url of fileUrls) {
      expect(NAVIGATION_FALLBACK_DENYLIST.test(url)).toBe(true)
    }
  })
})
