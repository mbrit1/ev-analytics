import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'
import featureBoundaries from './scripts/eslint-feature-boundaries.mjs'

export default defineConfig([
  // .claude holds local agent worktrees, which are other checkouts of this repository.
  globalIgnores(['dist', '.cloudflare/**', '.claude/**']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
    plugins: {
      boundaries: featureBoundaries,
    },
    rules: {
      'boundaries/feature-public-api': 'error',
    },
  },
  {
    files: ['src/shared/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/features/**'],
              message: 'Shared layer must remain domain-agnostic and may not import from features.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/infra/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/features/**'],
              message: 'Infrastructure layer may not import from features.',
            },
          ],
        },
      ],
    },
  },
])
