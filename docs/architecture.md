# Current architecture

EV Analytics is a React PWA for one authenticated driver. The app reads and
writes charging data on the device. It can save a session offline and show
the new totals before Supabase receives the upload.

## Where to start

Choose a task, then follow the guide to the relevant code, tests and decisions.

| Task | Start with | Also check |
| --- | --- | --- |
| Change a table, field or ownership constraint | [Data model](architecture/data-model.md) | [Remote refresh](architecture/offline-sync.md#remote-refresh) |
| Investigate pending uploads or a failed download | [Offline sync](architecture/offline-sync.md) | [Retry rules](architecture/offline-sync.md#retry-and-failure-behavior) |
| Check what a fresh download can restore | [Local and remote tables](architecture/data-model.md#local-and-remote-tables) | [Remote refresh](architecture/offline-sync.md#remote-refresh) and [cleanup limits](architecture/authentication.md#limits) |
| Change login, account switching or cleanup | [Authentication](architecture/authentication.md) | [Pending work](architecture/offline-sync.md#upload-recovery-banner) |
| Change a provider or retire a tariff | [Tariffs](architecture/tariffs.md) | [Session eligibility](architecture/sessions.md#session-provider-and-tariff-eligibility) and [historical costs](architecture/analytics.md#lifetime-overall-price) |
| Save or edit a receipt | [Sessions](architecture/sessions.md) | [Selection history](architecture/offline-sync.md#local-tariff-selection-history) |
| Explain a price or change a reporting period | [Analytics](architecture/analytics.md) | [Tariff dates](architecture/tariffs.md#validity-and-base-fees) |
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

Vite builds the app and Wrangler deploys the static assets to Cloudflare
Workers ([ADR 007](adr/007-cloudflare-workers-static-assets.md)). The browser
talks directly to Supabase for authentication and remote persistence.

## Rules across features

- A domain change and its outbox entries commit together. The UI observes
  committed local state. Uploads can fail independently of the save.
- Scope data to the signed-in owner. Supabase enforces row-level security.
  Some local history is absent from downloads, so an empty outbox alone
  cannot establish that the device can restore all its data.
- Keep historical pricing snapshots and integer cents. Preserve missing
  measurements as unavailable. Tariff dates use UTC days and Analytics
  groups sessions by local calendar periods.

## Code ownership and dependencies

| Layer | Owns | May depend on |
| --- | --- | --- |
| `src/app` | Application shell, authentication gating, top-level navigation, feature composition, and sync-runtime lifecycle | Feature public APIs, shared UI, and infrastructure types needed for composition |
| `src/features/<domain>` | Domain UI, hooks, models, validation, and workflows | Its own internals, `shared`, approved `infra` interfaces, and another feature's public `index.ts` API |
| `src/shared` | Domain-agnostic UI primitives and pure utilities | Other shared modules and platform/library APIs; never features |
| `src/infra` | Dexie schema, Supabase client, and mock adapters | Platform/library APIs; never features |

ESLint enforces the feature/shared/infra import boundaries in [`eslint.config.js`](../eslint.config.js). Cross-feature consumers must use the target feature's `index.ts`, which keeps each feature's internal components, hooks, services, and models private by default.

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
