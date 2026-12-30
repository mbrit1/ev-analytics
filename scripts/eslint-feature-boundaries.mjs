/**
 * Local ESLint plugin for the feature boundary in AGENTS.md: code outside a
 * feature may reach it only through src/features/<domain>/index.ts.
 *
 * Specifier patterns cannot express this, because whether `../../x/y` leaves a
 * feature depends on how deep the importing file is. The rule resolves each
 * relative path and judges where it lands.
 */
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const featuresRoot = path.join(repositoryRoot, 'src', 'features')

// Vitest takes module paths as plain strings, so they are not import syntax.
const vitestPathMethods = new Set(['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock'])

/** Returns the path segments below src/features, or null for anything outside it. */
function featureSegments(absolutePath) {
  const relative = path.relative(featuresRoot, absolutePath)
  if (!relative || relative.startsWith('..')) return null
  return relative.split(path.sep)
}

/** Returns whether Vite resolves this spelling to the feature's TypeScript barrel. */
function isPublicIndex(target, rest) {
  const suffix = rest.join('/')
  if (suffix === 'index.ts' || suffix === 'index.tsx') return true

  if (suffix === 'index.js') {
    return !existsSync(target)
      && (existsSync(`${target.slice(0, -3)}.ts`) || existsSync(`${target.slice(0, -3)}.tsx`))
  }

  if (suffix !== '' && suffix !== 'index') return false

  if (suffix === '') {
    if (!existsSync(target) || !statSync(target).isDirectory() || existsSync(path.join(target, 'package.json'))) {
      return false
    }
  } else if (existsSync(target)) {
    return false
  }

  if (
    suffix === ''
    && ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json']
      .some((extension) => existsSync(`${target}${extension}`))
  ) {
    return false
  }

  const directory = suffix === 'index' ? path.dirname(target) : target
  if (['.mjs', '.js', '.mts'].some((extension) => existsSync(path.join(directory, `index${extension}`)))) {
    return false
  }
  if (existsSync(path.join(directory, 'index.ts'))) return true
  return !existsSync(path.join(directory, 'index.jsx')) && existsSync(path.join(directory, 'index.tsx'))
}

const featurePublicApi = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      privatePath:
        'Import from features/{{domain}} (its index.ts) only; its other modules are private to that feature.',
    },
  },
  create(context) {
    const importerDomain = featureSegments(context.filename)?.[0]

    function check(source) {
      const specifier = source?.type === 'Literal' ? source.value : undefined
      if (typeof specifier !== 'string') return

      // Vite resolves a leading slash from the repository root.
      let target
      if (specifier.startsWith('.')) target = path.resolve(path.dirname(context.filename), specifier)
      else if (specifier.startsWith('/')) target = path.resolve(repositoryRoot, `.${specifier}`)
      else return

      const segments = featureSegments(target)
      if (!segments) return

      const [domain, ...rest] = segments
      if (domain === importerDomain) return
      if (isPublicIndex(target, rest)) return

      context.report({ node: source, messageId: 'privatePath', data: { domain } })
    }

    const checkSource = (node) => check(node.source)

    return {
      ImportDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ExportAllDeclaration: checkSource,
      ImportExpression: checkSource,
      TSImportType: checkSource,
      CallExpression(node) {
        const { callee } = node
        if (
          callee.type === 'MemberExpression'
          && callee.object.name === 'vi'
          && vitestPathMethods.has(callee.property.name)
        ) {
          check(node.arguments[0])
        }
      },
    }
  },
}

export default { rules: { 'feature-public-api': featurePublicApi } }
