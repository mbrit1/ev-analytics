import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

/**
 * Tests of layers that never touch the DOM. They skip jsdom, which otherwise
 * starts once per file and takes over a third of the suite's time.
 *
 * Sync services and the Supabase client stay in jsdom on purpose: they adapt to
 * browser globals such as `navigator.locks`, which Node provides in some versions.
 */
const nodeTests = [
  'scripts/**/*.test.ts',
  'worker/**/*.test.ts',
  'src/features/*/model/**/*.test.ts',
  'src/features/charging-*/services/**/*.test.ts',
  'src/infra/db/**/*.test.ts',
  'src/mocks/**/*.test.ts',
]

// Local agent worktrees hold other checkouts of this repository.
const exclude = [...configDefaults.exclude, '.claude/**']

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
    }),
  ],
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: nodeTests,
          exclude,
          setupFiles: ['./src/test/setup.node.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          exclude: [...exclude, ...nodeTests],
          setupFiles: ['./src/test/setup.ts'],
        },
      },
    ],
  },
})
