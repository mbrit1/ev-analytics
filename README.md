# EV Charging Analytics PWA

[![CI](https://github.com/mbrit1/ev-analytics/actions/workflows/ci.yml/badge.svg)](https://github.com/mbrit1/ev-analytics/actions/workflows/ci.yml)
[![CodeQL](https://github.com/mbrit1/ev-analytics/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/mbrit1/ev-analytics/actions/workflows/codeql-analysis.yml)

Private, offline-first EV charging analytics as a mobile-focused PWA.

## Overview

This app replaces spreadsheet workflows with structured EV charging session tracking, tariff-aware cost calculations, and personal charging analytics. The core product promise is offline-first behavior: users can create and edit charging data without connectivity, then sync safely when back online.

## Current Capabilities

- Offline-first charging session entry and editing
- Local persistence with Dexie and queued sync via the outbox pattern
- User-triggered recovery for duplicate provider-name sync conflicts
- Guidance for unsent changes, with a manual retry when an upload is ready
- Private, single-user Supabase backend with default-deny RLS
- Tariff, provider, and charging plan modeling
- Monthly charging-session spend and provider-billed energy analytics
- Driving cost and consumption per 100 km, measured between recorded odometer and start SoC values ([calculation semantics](./docs/architecture/analytics.md#driving))
- Lifetime Overall Price, including applicable fixed costs ([calculation semantics](./docs/architecture/analytics.md#lifetime-overall-price))
- PWA service worker and mobile-first UX

## Signing out with offline changes

Sign Out checks this browser’s upload queue. If a change is waiting or the
check fails, the app stops sign-out to protect work that may exist only on
this device. Choose **Keep working** or press Escape to return to your form.
While signed in, you can still record receipts offline.

Keep this browser’s data, and in private browsing keep the tab open until sync
finishes. Reconnect before retrying. **Check again** only checks the queue and
your session. **Retry sync** requests a sync pass when eligible work is waiting.
If you see **Review provider conflict**, review the two providers before
confirming any changes. After recovery, choose **Sign Out** again.

See [blocked sign-out recovery](./docs/infrastructure-runbook.md#blocked-sign-out)
if uploads remain delayed or blocked.

## Tech Stack

- React 19 + TypeScript + Vite
- Tailwind CSS 4
- Dexie + Supabase
- react-hook-form + zod
- Vitest + React Testing Library + MSW + fake-indexeddb
- vite-plugin-pwa + Cloudflare Vite plugin and CLI

## Project Structure

Application code lives in `src/` and is organized by app shell, feature domains, shared building blocks, and infrastructure adapters.

```text
src/
  app/
  features/
    analytics/
    auth/
    charging-plans/
    charging-sessions/
    offline-sync/
  shared/
    ui/
    lib/
  infra/
    db/
    supabase/
    mocks/
  test/
  mocks/
```

### Layer Responsibilities

- `src/app/`: app composition, top-level shell, and provider wiring
- `src/features/<domain>/`: domain workflows with local `components/`, `hooks/`, `services/`, and `model/`
- `src/shared/ui/`: reusable, domain-agnostic UI primitives
- `src/shared/lib/`: pure shared helpers without infrastructure dependencies
- `src/infra/`: technical adapters and integrations

### Import Boundary Rules

- `features` may depend on `shared` and approved `infra` interfaces
- `shared` must remain domain-agnostic and never import from `features`
- `infra` contains implementation details and must not import from `features`
- Cross-feature imports must go through `src/features/<domain>/index.ts`

## Architecture Rules

These rules are central to the product and should be treated as non-negotiable unless an ADR says otherwise:

- Data entry must remain offline-first and must not require connectivity
- Local writes should go through Dexie with optimistic UI and later sync
- Sync should follow the outbox pattern
- Supabase stays private and single-user with authenticated, default-deny access
- Money is stored as integer cents
- Dates are stored in UTC
- Charging sessions must preserve tariff snapshots

Start with the [architecture map](./docs/architecture.md#where-to-start) to find the guide, source files and tests for a task.

## Quick Start

1. Use the repository-pinned Node.js version 22.22.2 from `.nvmrc` (supported ranges: 22.x ≥22.22.2, 24.x ≥24.15.0, or 26+).

2. Install dependencies:

   ```bash
   npm install
   ```

3. Create `.env.local` from `.env.example`:

   ```env
   VITE_SUPABASE_URL=your-project-url
   VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
   ```

4. Start the app:

   ```bash
   npm run dev
   ```

For environment provisioning and deployment, see the [infrastructure runbook](./docs/infrastructure-runbook.md).

For development with seeded mock auth and data, see [Mock development](./docs/infrastructure-runbook.md#mock-development).

## Scripts

- `npm run dev`: start Vite locally
- `npm run build`: type-check and build production assets
- `npm run build:analyze`: build with bundle analysis output in `dist/bundle-stats.json`
- `npm run lint`: run ESLint
- `npm run test`: run Vitest in watch mode
- `npm run test -- --run`: run the test suite once
- `npm run preview`: build and preview locally in the Workers runtime
- `npm run deploy`: build and deploy with the Cloudflare CLI
- `npm run commits:check -- origin/main..HEAD` checks the [outgoing commit messages](./CONTRIBUTING.md#git-workflow)
- `npm run test:commits` tests the commit checker against disposable Git histories
- `npm run docs:check`: validate active documentation links, anchors, and stale references

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development conventions, architecture boundaries, testing requirements, design governance, and the Git and pull-request workflow.

## Documentation

- [CONTRIBUTING.md](./CONTRIBUTING.md): canonical engineering workflow for human contributors
- [Coding standards](./CODING_STANDARDS.md) for engineering judgement during review
- [AGENTS.md](./AGENTS.md): repository-wide instructions for coding agents
- [Infrastructure runbook](./docs/infrastructure-runbook.md): local setup, Supabase provisioning, and Cloudflare deployment
- [Architecture map](./docs/architecture.md) and topic guides for data, sync, authentication, tariffs, sessions, analytics and navigation
- [Provider-conflict recovery requirements](https://github.com/mbrit1/ev-analytics/issues/177): canonical acceptance criteria
- [Provider-conflict recovery ADR](./docs/adr/010-provider-conflict-reconciliation.md): rationale, safety boundaries, and rollback posture
- [docs/adr/](./docs/adr/): architecture decision records
- [UI design governance](./docs/design/): current design-system baseline and UI review checklist
