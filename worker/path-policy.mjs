/**
 * Workbox and the request Worker share this denylist so asset paths and file-like
 * URLs never become SPA navigation fallbacks.
 */
export const NAVIGATION_FALLBACK_DENYLIST = /^\/(?:assets|icons)(?:\/|(?=\?|$))|^\/(?:[^?]*\/)?[^/?]*\.[^/?]+\/?(?=\?|$)/

/** Returns whether a URL pathname may use the app shell as a navigation fallback. */
export function isExtensionlessAppPath(pathname) {
  return typeof pathname === 'string'
    && pathname.startsWith('/')
    && !NAVIGATION_FALLBACK_DENYLIST.test(pathname)
}
