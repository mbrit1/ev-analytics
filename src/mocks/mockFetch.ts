import { getResponse } from 'msw'
import { handlers } from './handlers'

let mockFetch: typeof fetch | undefined

/**
 * Answers requests that match a mock handler inside the page and sends all
 * others to the browser's own `fetch`.
 *
 * This replaces MSW's service worker because some embedded browsers cannot
 * register one, which would keep mock mode from rendering at all.
 */
export function installMockFetch(): void {
  if (mockFetch && globalThis.fetch === mockFetch) {
    return
  }

  const originalFetch = globalThis.fetch
  mockFetch = async (input, init) => {
    const request = new Request(input, init)
    // Handlers may read the body, so they get a copy and the original stays sendable.
    const mockedResponse = await getResponse(handlers, request.clone())
    return mockedResponse ?? originalFetch(request)
  }
  globalThis.fetch = mockFetch
}
