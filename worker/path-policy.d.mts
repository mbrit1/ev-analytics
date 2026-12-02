/** Workbox denylist for protected asset roots and file-like URL paths. */
export const NAVIGATION_FALLBACK_DENYLIST: RegExp

/** Returns whether a URL pathname may use the app shell as a navigation fallback. */
export function isExtensionlessAppPath(pathname: string): boolean
