# Current Architecture

This document maps the architecture implemented in the repository today. It describes how the pieces fit together; it is not a roadmap or a substitute for the rationale preserved in [architecture decision records](./adr/). When this guide and the code disagree, the code and schema are authoritative and this guide must be corrected.

## System Overview

EV Analytics is a client-rendered React PWA with an offline-first data path. Dexie/IndexedDB is the application's operational data store, while Supabase provides authentication and private remote persistence. An authenticated sync runtime hydrates selected remote tables into Dexie and replays locally queued mutations to Supabase.

```mermaid
flowchart LR
  UI["React feature UI"] --> Service["Feature service"]
  Service --> Transaction["Dexie transaction"]
  Transaction --> Domain["Local domain table"]
  Transaction --> Outbox["sync_outbox"]
  Domain --> LiveQuery["Dexie live query"]
  LiveQuery --> UI
  Outbox --> Runtime["Authenticated sync runtime"]
  Runtime --> Supabase["Supabase with RLS"]
  Supabase --> Hydration["Initial hydration"]
  Hydration --> Domain
```

Hosting is intentionally separate from the data architecture. Vite builds the SPA and Wrangler deploys it as Cloudflare Workers static assets, as recorded in [ADR 007](./adr/007-cloudflare-workers-static-assets.md).

## Code Ownership and Dependencies

The repository uses four application layers:

| Layer | Owns | May depend on |
| --- | --- | --- |
| `src/app` | Application shell, authentication gating, top-level navigation, feature composition, and sync-runtime lifecycle | Feature public APIs, shared UI, and infrastructure types needed for composition |
| `src/features/<domain>` | Domain UI, hooks, models, validation, and workflows | Its own internals, `shared`, approved `infra` interfaces, and another feature's public `index.ts` API |
| `src/shared` | Domain-agnostic UI primitives and pure utilities | Other shared modules and platform/library APIs; never features |
| `src/infra` | Dexie schema, Supabase client, and mock adapters | Platform/library APIs; never features |

ESLint enforces the feature/shared/infra import boundaries in [`eslint.config.js`](../eslint.config.js). Cross-feature consumers must use the target feature's `index.ts`, which keeps each feature's internal components, hooks, services, and models private by default.

A representative dependency path is the Analytics flow:

1. [`AnalyticsPage`](../src/features/analytics/components/AnalyticsPage.tsx) calls the analytics hook.
2. [`useMonthlySessionSpend`](../src/features/analytics/hooks/useMonthlySessionSpend.ts) imports `useSessions` through the `charging-sessions` feature API.
3. [`useSessions`](../src/features/charging-sessions/hooks/useSessions.ts) reads through the charging-session service and subscribes with Dexie `useLiveQuery`.
4. The service depends on the database types and tables exported by [`src/infra/db`](../src/infra/db/index.ts).

The app shell may compose and lazy-load feature UI. Domain behavior remains inside feature services rather than moving into `src/app`.

## Topic guides

- [Data model](./architecture/data-model.md)
- [Offline synchronization](./architecture/offline-sync.md)
- [Authentication and local ownership](./architecture/authentication.md)
- [Tariffs and providers](./architecture/tariffs.md)
- [Charging sessions](./architecture/sessions.md)
- [Analytics](./architecture/analytics.md)
- [Navigation and overlays](./architecture/navigation.md)

## Security, Hosting, and Operational Sources

- Authentication and remote ownership: [ADR 004](./adr/004-supabase-auth-and-rls.md)
- Offline storage: [ADR 002](./adr/002-dexie-offline-first.md)
- Outbox synchronization: [ADR 005](./adr/005-outbox-sync-strategy.md)
- Session pricing snapshots: [ADR 006](./adr/006-tariff-snapshots.md)
- Overall Price fixed-cost authority: [ADR 008](./adr/008-overall-price-fixed-cost-authority.md)
- Provider active-tariff invariants: [ADR 009](./adr/009-provider-active-tariff-invariants.md)
- Cloudflare hosting: [ADR 007](./adr/007-cloudflare-workers-static-assets.md)
- Environment provisioning and deployment: [infrastructure runbook](./infrastructure-runbook.md)

## Updating This Guide

Update this guide when implemented data flow, ownership boundaries, persistence tables, synchronization behavior, or analytics semantics change. Record why a significant architectural choice changed in an ADR; keep this guide focused on what the system does now.
