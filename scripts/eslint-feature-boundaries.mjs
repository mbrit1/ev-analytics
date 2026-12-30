/**
 * Local ESLint plugin for the feature boundary in AGENTS.md: code outside a
 * feature may reach it only through src/features/<domain>/index.ts.
 *
 * Specifier patterns cannot express this, because whether `../../x/y` leaves a
 * feature depends on how deep the importing file is. The rule resolves each
 * relative path and judges where it lands.
 *
 * It does not read the file system, so it assumes index.ts is the only entry
 * point of each feature. scripts/eslint-boundaries.test.ts enforces that.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const featuresRoot = path.join(repositoryRoot, 'src', 'features')

// Vitest takes module paths as plain strings, so they are not import syntax.
const vitestPathMethods = new Set(['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock'])

// Spellings of a feature's public API: the directory or its index.ts.
const publicIndexPaths = new Set(['', 'index', 'index.js', 'index.ts'])

/**
 * Returns the path segments below src/features, or null for anything outside it.
 * Ignores case because macOS resolves `Features/` to the same files.
 */
function featureSegments(absolutePath) {
  const relative = path.relative(featuresRoot.toLowerCase(), absolutePath.toLowerCase())
  if (!relative || relative.startsWith('..')) return null
  // Keep the written case, so only an exact index spelling counts as public.
  return absolutePath.slice(-relative.length).split(path.sep)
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
    const importerDomain = featureSegments(context.filename)?.[0].toLowerCase()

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
      if (domain.toLowerCase() === importerDomain) return
      if (publicIndexPaths.has(rest.join('/'))) return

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
