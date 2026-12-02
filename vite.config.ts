import { resolve } from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import { visualizer } from 'rollup-plugin-visualizer'

import { cloudflare } from "@cloudflare/vite-plugin";
import { createSecurityHeaders } from './scripts/security-headers.mjs'
import { findMissingStartupModules } from './scripts/startup-module-guard.ts'
import { NAVIGATION_FALLBACK_DENYLIST } from './worker/path-policy.mjs'

const startupSources = [
  'src/features/charging-plans/components/TariffList.tsx',
  'src/features/charging-plans/components/TariffForm.tsx',
  'src/features/offline-sync/services/syncEngine.ts',
]

function protectStartupModules(): Plugin {
  return {
    name: 'protect-startup-modules',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'client',
    generateBundle(_, bundle) {
      const root = this.environment.config.root
      const entryId = resolve(root, 'index.html').replaceAll('\\', '/')
      const chunks = Object.values(bundle).filter((output) => output.type === 'chunk')
      const entry = chunks.find((chunk) =>
        chunk.isEntry && chunk.facadeModuleId?.replaceAll('\\', '/') === entryId
      )
      if (!entry) this.error('Cannot verify startup modules: browser entry index.html is missing.')

      const missing = findMissingStartupModules(
        chunks,
        entry.fileName,
        startupSources.map((source) => resolve(root, source)),
      )
      if (missing.length) {
        this.error(`Missing from the browser startup graph: ${missing.map((source) => source.split(/[\\/]/).at(-1)).join(', ')}`)
      }
    },
  }
}

function cloudflareStaticAssetSecurityHeaders(supabaseUrl: string): Plugin {
  return {
    name: 'cloudflare-static-asset-security-headers',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'client',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: '_headers',
        source: createSecurityHeaders(supabaseUrl),
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const shouldAnalyze = process.env.ANALYZE === 'true'
  const supabaseUrl = env.VITE_SUPABASE_URL

  const pwaPlugins = VitePWA({
    registerType: 'autoUpdate',
    includeAssets: [
      'icons/favicon.ico',
      'icons/favicon-16x16.png',
      'icons/favicon-32x32.png',
      'icons/apple-touch-icon.png',
      'icons/icon-192x192.png',
      'icons/icon-512x512.png',
      'icons/icon-maskable-512x512.png',
    ],
    workbox: {
      // The worker is served from public/ for local mock mode only.
      globIgnores: ['**/mockServiceWorker.js'],
      navigateFallbackDenylist: [NAVIGATION_FALLBACK_DENYLIST],
    },
    manifest: {
      name: 'EV Analytics',
      short_name: 'EV Analytics',
      description: 'Offline-first EV charging analytics and tariff management',
      theme_color: '#ffffff',
      icons: [
        {
          src: 'icons/icon-192x192.png',
          sizes: '192x192',
          type: 'image/png'
        },
        {
          src: 'icons/icon-512x512.png',
          sizes: '512x512',
          type: 'image/png'
        },
        {
          src: 'icons/icon-maskable-512x512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable'
        }
      ]
    }
  })

  const plugins = [
    react(),
    tailwindcss(),
    protectStartupModules(),
    ...pwaPlugins.map((plugin) => ({
      ...plugin,
      applyToEnvironment: (environment) => environment.name === 'client',
    } satisfies Plugin)),
    cloudflareStaticAssetSecurityHeaders(supabaseUrl),
    cloudflare({
      // DevTools inspector is optional for this SPA and prevents local dev
      // startup in restricted environments that cannot bind the default port.
      inspectorPort: false,
    }),
  ]

  if (shouldAnalyze) {
    plugins.push(
      visualizer({
        filename: 'dist/bundle-stats.json',
        template: 'raw-data',
        gzipSize: true,
        brotliSize: true,
      }) as never,
    )
  }

  return {
  build: {
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replaceAll('\\', '/')

          if (!normalizedId.includes('/node_modules/')) return

          if (normalizedId.includes('/node_modules/@supabase/')) {
            return 'vendor-supabase'
          }
          if (
            normalizedId.includes('/node_modules/dexie/')
            || normalizedId.includes('/node_modules/dexie-react-hooks/')
          ) {
            return 'vendor-dexie'
          }
          if (normalizedId.includes('/node_modules/lucide-react/')) {
            return 'vendor-ui'
          }
          if (
            normalizedId.includes('/node_modules/zod/')
            || normalizedId.includes('/node_modules/react-hook-form/')
            || normalizedId.includes('/node_modules/@hookform/')
          ) {
            return 'vendor-forms'
          }
          if (
            normalizedId.includes('/node_modules/react/')
            || normalizedId.includes('/node_modules/react-dom/')
            || normalizedId.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react'
          }

          return 'vendor-misc'
        },
      },
    },
  },
  plugins,
}
})
