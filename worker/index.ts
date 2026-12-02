import { isExtensionlessAppPath } from './path-policy.mjs'

interface Env {
  ASSETS: {
    fetch(request: Request): Promise<Response>
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!isAppShellNavigation(request)) {
      return new Response('Not Found', { status: 404 })
    }

    const appShellUrl = new URL('/', request.url)
    return env.ASSETS.fetch(new Request(appShellUrl, request))
  },
}

function isAppShellNavigation(request: Request): boolean {
  if (request.method !== 'GET' || request.headers.get('Sec-Fetch-Mode') !== 'navigate') {
    return false
  }

  return isExtensionlessAppPath(new URL(request.url).pathname)
}
