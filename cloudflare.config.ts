import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'ev-analytics',
    compatibilityDate: '2026-05-14',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: './worker/index.ts',
    observability: { enabled: true },
    assets: { notFoundHandling: 'none' },
    env: { ASSETS: bindings.assets() },
  },
})
