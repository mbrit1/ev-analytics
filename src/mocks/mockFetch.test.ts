import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installMockFetch } from './mockFetch'

vi.mock('./handlers', () => ({
  handlers: [
    http.post('https://mock.supabase.test/rest/v1/providers', async ({ request }) => {
      return HttpResponse.json({ received: await request.json() }, { status: 201 })
    }),
  ],
}))

/**
 * Test suite for the in-page mock fetch.
 *
 * Verifies mock mode answers handled requests without a service worker and
 * leaves every other request to the browser.
 */
describe('installMockFetch', () => {
  const pageFetch = globalThis.fetch
  const originalFetch = vi.fn<typeof fetch>()

  beforeEach(() => {
    originalFetch.mockReset()
    originalFetch.mockImplementation(async () => new Response('from network'))
    globalThis.fetch = originalFetch
  })

  afterEach(() => {
    globalThis.fetch = pageFetch
  })

  it('answers a handled request with the mock response', async () => {
    // Arrange
    installMockFetch()

    // Act
    const response = await fetch('https://mock.supabase.test/rest/v1/providers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Tesla' }),
    })

    // Assert
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ received: { name: 'Tesla' } })
    expect(originalFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['a URL and options', (url: string, init: RequestInit) => fetch(url, init)],
    ['a Request', (url: string, init: RequestInit) => fetch(new Request(url, init))],
  ])('passes an unhandled request made with %s to the original fetch unchanged', async (_, send) => {
    // Arrange
    installMockFetch()

    // Act
    const response = await send('https://other.test/items?id=1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-trace': 'abc' },
      body: JSON.stringify({ name: 'unhandled' }),
    })

    // Assert
    expect(await response.text()).toBe('from network')
    expect(originalFetch).toHaveBeenCalledTimes(1)
    const forwarded = new Request(...originalFetch.mock.calls[0])
    expect(forwarded.url).toBe('https://other.test/items?id=1')
    expect(forwarded.method).toBe('PUT')
    expect(forwarded.headers.get('content-type')).toBe('application/json')
    expect(forwarded.headers.get('x-trace')).toBe('abc')
    expect(await forwarded.json()).toEqual({ name: 'unhandled' })
  })

  it('does not wrap fetch again when installed twice', async () => {
    // Arrange
    installMockFetch()
    const installedFetch = globalThis.fetch

    // Act
    installMockFetch()

    // Assert
    expect(installedFetch).not.toBe(originalFetch)
    expect(globalThis.fetch).toBe(installedFetch)
  })
})
