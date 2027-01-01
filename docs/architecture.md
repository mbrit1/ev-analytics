# Current architecture

EV Analytics is a React PWA for one authenticated driver. The app reads and
writes charging data on the device. It can save a session offline and show
the new totals before Supabase receives the upload.

## Where to start

Choose a task, then follow the guide to the relevant code, tests and decisions.

| Task | Start with | Also check |
| --- | --- | --- |
| Add or change a stored field | [Field checklist](architecture/data-model.md#adding-or-changing-a-field) | [Existing Supabase projects](architecture/data-model.md#rolling-out-a-remote-change) |
| Change a table or ownership constraint | [Data model](architecture/data-model.md) | [Remote refresh](architecture/offline-sync.md#remote-refresh) |
| Investigate pending uploads or a failed download | [Offline sync](architecture/offline-sync.md) | [Retry rules](architecture/offline-sync.md#retry-and-failure-behavior) |
| Check what a fresh download can restore | [Local and remote tables](architecture/data-model.md#local-and-remote-tables) | [Remote refresh](architecture/offline-sync.md#remote-refresh) and [cleanup limits](architecture/authentication.md#limits) |
| Change login, account switching or cleanup | [Authentication](architecture/authentication.md) | [Pending work](architecture/offline-sync.md#upload-recovery-banner) |
| Change a provider or retire a tariff | [Tariffs](architecture/tariffs.md) | [Session eligibility](architecture/sessions.md#session-provider-and-tariff-eligibility) and [historical costs](architecture/analytics.md#lifetime-overall-price) |
| Save or edit a receipt | [Sessions](architecture/sessions.md) | [Selection history](architecture/offline-sync.md#local-tariff-selection-history) |
| Explain a price or change a reporting period | [Analytics](architecture/analytics.md) | [Tariff dates](architecture/tariffs.md#validity-and-base-fees) |
| Change the service worker, routing or updates | [App delivery](#app-delivery-and-updates) | [Deployment checks](infrastructure-runbook.md#asset-routing-and-version-skew-smoke-check) |
| Change browser history, overlays or focus | [Navigation](architecture/navigation.md) | [Session continuity](architecture/sessions.md#sessions-presentation-and-continuity) |

## System overview

```mermaid
flowchart TB
  Driver([Driver]) --> UI
  Host[Cloudflare Workers] -. static assets .-> UI
  subgraph Device[Browser or installed PWA]
    UI[React UI] --> Services[Feature services]
    Services -->|Local transaction| DB[(Dexie / IndexedDB)]
    DB -->|Live queries| UI
    DB -->|Queued writes| Sync[Sync runtime]
    Sync -->|Apply downloads| DB
  end
  subgraph Cloud[Supabase]
    Auth[Auth]
    Remote[(PostgreSQL with RLS)]
  end
  UI -->|Session| Auth
  Sync -->|Authenticated upserts| Remote
  Remote -->|Owner data| Sync
```

The browser talks directly to Supabase for authentication and remote
persistence.

## App delivery and updates

Vite builds the Worker and its static assets from
[cloudflare.config.ts](../cloudflare.config.ts). Vite preview and the Cloudflare
CLI use the same build output ([ADR 007](adr/007-cloudflare-workers-static-assets.md)).

- A generated service worker precaches the build, so the app can open offline.
- A new service worker activates and takes control without asking. An open
  page is not reloaded and keeps running its old code until the driver reloads
  or reopens it. An old page can therefore still write and upload after a
  release.
- Because the old page can no longer count on fetching its old files, the
  build fails if the tariff list, tariff form or sync engine leave the startup
  bundle.
- The [Worker](../worker/index.ts) handles requests that match no file. A
  browser page navigation to a path without a file extension, outside
  `/assets` and `/icons`, gets the app shell. Other misses return 404.
  Workbox uses the same [path policy](../worker/path-policy.mjs) offline.
- The build writes the [security headers](../scripts/security-headers.mjs).
- Development startup removes registered service workers.

Code and tests: [build configuration](../vite.config.ts) ·
[startup bundle check](../scripts/startup-module-guard.ts)
([tests](../scripts/startup-module-guard.test.ts)) ·
[path policy tests](../worker/path-policy.test.ts) ·
[deployment probe](../scripts/check-worker-assets.mjs) ·
[development startup](../src/app/bootstrap.ts)
([tests](../src/app/bootstrap.test.ts))

## Rules across features

- A domain change and its outbox entries commit together. The UI observes
  committed local state. Uploads can fail independently of the save.
- Scope data to the signed-in owner. Supabase enforces row-level security.
  Some local history is absent from downloads, so an empty outbox alone
  cannot establish that the device can restore all its data.
- Keep historical pricing snapshots and integer cents. Preserve missing
  measurements as unavailable. Tariff dates use UTC days and Analytics
  groups sessions by local calendar periods.

[Driving](architecture/analytics.md#driving) measures the distance between
two readings within each reporting window. It corrects billed energy and
stored spend for the change in battery level and adds qualifying base fees
for the measured days before calculating cost per 100 km.

## Code ownership and dependencies

| Layer | Owns | May depend on |
| --- | --- | --- |
| `src/app` | Application shell, authentication gating, top-level navigation, feature composition, and sync-runtime lifecycle | Feature public APIs, shared UI, and infrastructure types needed for composition |
| `src/features/<domain>` | Domain UI, hooks, models, validation, and workflows | Its own internals, `shared`, approved `infra` interfaces, and another feature's public `index.ts` API |
| `src/shared` | Domain-agnostic UI primitives and pure utilities | Other shared modules and platform/library APIs; never features |
| `src/infra` | Dexie schema, Supabase client, and mock adapters | Platform/library APIs; never features |

ESLint enforces the feature/shared/infra import boundaries in [`eslint.config.js`](../eslint.config.js). Cross-feature consumers must use the target feature's `index.ts`, which keeps each feature's internal components, hooks, services, and models private by default. The check is a [local rule](../scripts/eslint-feature-boundaries.mjs) ([tests](../scripts/eslint-boundaries.test.ts)) that resolves relative paths, so it applies at any folder depth, including to Vitest module mocks. It judges paths without reading the file system, so those tests also keep `index.ts` the only entry point of each feature. A test that has to replace a feature's internal module disables the rule on that line and says why.

The shell composes and lazy-loads feature UI. Features own domain behavior.
For example, the Analytics summary follows this import path into local storage.

```mermaid
flowchart TD
  Page[AnalyticsPage] --> Spend[useMonthlySessionSpend]
  Spend -->|charging-sessions public API| Sessions[useSessions]
  Sessions --> Service[Session service]
  Service --> DB[Infrastructure database API]
```

Trace it from [AnalyticsPage](../src/features/analytics/components/AnalyticsPage.tsx)
through [useMonthlySessionSpend](../src/features/analytics/hooks/useMonthlySessionSpend.ts)
and [useSessions](../src/features/charging-sessions/hooks/useSessions.ts) to
[sessionService](../src/features/charging-sessions/services/sessionService.ts)
and the [Dexie adapter](../src/infra/db/index.ts).

## Related references

Use the [glossary](../GLOSSARY.md) for product terms, the [ADRs](adr/) for
decision history, the [design baseline](design/design-system-baseline.html)
for UI patterns and the [runbook](infrastructure-runbook.md) for provisioning,
deployment and recovery. The implementation and schema are authoritative.
Correct the affected guide when it disagrees with them.
