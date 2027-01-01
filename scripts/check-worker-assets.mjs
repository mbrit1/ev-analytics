import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url))
const assetsDirectory = resolve(repositoryRoot, '.cloudflare/output/v1/workers/default/assets')
const indexHtml = readFileSync(resolve(assetsDirectory, 'index.html'), 'utf8')
const securityHeaders = readFileSync(resolve(assetsDirectory, '_headers'), 'utf8')
const jsPath = indexHtml.match(/<script[^>]+src="([^"]+\.js)"/)?.[1]
const cssPath = indexHtml.match(/<link[^>]+href="([^"]+\.css)"/)?.[1]
const expectedCsp = securityHeaders.match(/^  Content-Security-Policy: (.+)$/m)?.[1]

if (!jsPath || !cssPath || !expectedCsp) {
  throw new Error('Expected security headers, JS and CSS in the built Worker assets.')
}

const port = await getAvailablePort()
const origin = `http://127.0.0.1:${port}`
const vitePath = new URL('../node_modules/vite/bin/vite.js', import.meta.url)
const preview = spawn(process.execPath, [
  fileURLToPath(vitePath),
  'preview',
  '--host',
  '127.0.0.1',
  '--port',
  String(port),
  '--strictPort',
], {
  cwd: repositoryRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, NO_COLOR: '1' },
})
const failuresForCurrentRun = []

let previewOutput = ''
preview.stdout.setEncoding('utf8').on('data', (chunk) => { previewOutput += chunk })
preview.stderr.setEncoding('utf8').on('data', (chunk) => { previewOutput += chunk })

try {
  await waitForServer()

  await check('built JavaScript asset is served with JavaScript MIME', async () => {
    const response = await request(`${origin}${jsPath}`)
    assertStatus(response, 200)
    assertHeaderIncludes(response, 'content-type', 'javascript')
  })

  await check('service worker is served with JavaScript MIME', async () => {
    const response = await request(`${origin}/sw.js`)
    assertStatus(response, 200)
    assertHeaderIncludes(response, 'content-type', 'javascript')
  })

  await check('manifest is served with a JSON MIME type', async () => {
    const response = await request(`${origin}/manifest.webmanifest`)
    assertStatus(response, 200)
    assertHeaderIncludes(response, 'content-type', 'json')
  })

  await check('missing JavaScript stays a 404 for navigation and subresource requests', async () => {
    for (const headers of [{ 'Sec-Fetch-Mode': 'navigate' }, { 'Sec-Fetch-Mode': 'no-cors' }]) {
      const response = await request(`${origin}/assets/missing.js`, { headers })
      assertStatus(response, 404)
      assertNotHtml(response)
    }
  })

  await check('missing CSS stays a 404 for navigation and subresource requests', async () => {
    for (const headers of [{ 'Sec-Fetch-Mode': 'navigate' }, { 'Sec-Fetch-Mode': 'no-cors' }]) {
      const response = await request(`${origin}/assets/missing.css`, { headers })
      assertStatus(response, 404)
      assertNotHtml(response)
    }
  })

  await check('extensionless navigation misses under protected asset prefixes stay 404', async () => {
    for (const path of ['/assets/missing', '/icons/missing', '/assets?probe=1', '/icons?probe=1']) {
      const response = await request(`${origin}${path}`, {
        headers: { 'Sec-Fetch-Mode': 'navigate' },
      })
      assertStatus(response, 404)
      assertNotHtml(response)
    }
  })

  await check('extensionless page navigation returns the app shell and security headers', async () => {
    const response = await request(`${origin}/analytics?period=month&label=a.b%2Fc`, {
      headers: { 'Sec-Fetch-Mode': 'navigate' },
    })
    if (response.status !== 200) {
      const body = await response.text()
      throw new Error(`Expected HTTP 200, received ${response.status}; location=${JSON.stringify(response.headers.get('location'))}; body=${JSON.stringify(body.slice(0, 120))}.`)
    }
    assertHeaderIncludes(response, 'content-type', 'text/html')
    assertHeaderEquals(response, 'content-security-policy', expectedCsp)
    assertHeaderEquals(response, 'x-content-type-options', 'nosniff')
    await assertBodyIncludes(response, '<div id="root"></div>')
  })

  await check('non-navigation extensionless misses return a non-HTML 404', async () => {
    const response = await request(`${origin}/analytics?period=month`, {
      headers: { 'Sec-Fetch-Mode': 'no-cors' },
    })
    assertStatus(response, 404)
    assertNotHtml(response)
  })

  await check('HEAD page misses do not receive the navigation fallback', async () => {
    const response = await request(`${origin}/analytics?period=month`, {
      method: 'HEAD',
      headers: { 'Sec-Fetch-Mode': 'navigate' },
    })
    assertStatus(response, 404)
    assertNotHtml(response)
  })

  if (failuresForCurrentRun.length > 0) {
    console.error(`Worker asset HTTP checks failed (${failuresForCurrentRun.length}):`)
    for (const failure of failuresForCurrentRun) console.error(`- ${failure}`)
    process.exitCode = 1
  } else {
    console.log('Worker asset HTTP checks passed.')
  }
} finally {
  preview.kill('SIGTERM')
  await waitForExit(preview)
}

async function check(label, run) {
  try {
    await run()
    console.log(`PASS ${label}`)
  } catch (error) {
    failuresForCurrentRun.push(`${label}: ${error.message}`)
  }
}

async function waitForServer() {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (preview.exitCode !== null || preview.signalCode !== null) {
      throw new Error(`Worker preview exited before becoming ready.\n${previewOutput}`)
    }

    try {
      const response = await request(origin, { timeout: 1_000 })
      if (response.status < 500) return
    } catch {
      // Worker preview is still booting or the local port is not open yet.
    }

    await delay(250)
  }

  throw new Error(`Timed out waiting for local Worker preview.\n${previewOutput}`)
}

function request(url, { timeout = 5_000, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, options, (incoming) => {
      const chunks = []
      incoming.once('error', reject)
      incoming.on('data', (chunk) => chunks.push(chunk))
      incoming.on('end', () => {
        const headers = new Headers()
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry))
          else if (value !== undefined) headers.set(name, value)
        }
        const body = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: incoming.statusCode ?? 0,
          headers,
          text: async () => body,
        })
      })
    })
    outgoing.once('error', reject)
    outgoing.setTimeout(timeout, () => outgoing.destroy(new Error(`HTTP request timed out after ${timeout} ms.`)))
    outgoing.end()
  })
}

async function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    delay(5_000),
  ])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

async function getAvailablePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not reserve a local port.')
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return address.port
}

function assertStatus(response, expected) {
  if (response.status !== expected) throw new Error(`Expected HTTP ${expected}, received ${response.status}.`)
}

function assertHeaderIncludes(response, name, value) {
  const actual = response.headers.get(name)
  if (!actual?.includes(value)) throw new Error(`Expected ${name} to include ${JSON.stringify(value)}, received ${JSON.stringify(actual)}.`)
}

function assertHeaderEquals(response, name, expected) {
  const actual = response.headers.get(name)
  if (actual !== expected) throw new Error(`Expected ${name} ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}.`)
}

function assertNotHtml(response) {
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('text/html')) throw new Error(`Expected non-HTML response, received ${contentType}.`)
}

async function assertBodyIncludes(response, expected) {
  const body = await response.text()
  if (!body.includes(expected)) throw new Error(`Response body did not include ${JSON.stringify(expected)}.`)
}
