# Data model

[Architecture overview](../architecture.md)

Use this map to trace a stored receipt to its tariff version. For upload order
and pending writes, see [offline sync](offline-sync.md).

The canonical local model and Dexie versions live in [`src/infra/db/db.ts`](../../src/infra/db/db.ts). The canonical clean-import remote schema, constraints, indexes, foreign keys, and RLS policies live in [`supabase/schema.sql`](../../supabase/schema.sql). Do not duplicate those complete definitions in documentation.

## Relationships

The four remote tables below share an owner. Each edge represents a foreign
key that includes `user_id`. Read `||` as exactly one, `|o` as optional on
the left and `o{` as zero or more on the right.

```mermaid
erDiagram
  providers ||--o{ charging_plans : offers
  providers ||--o{ provider_plan_selections : records
  charging_plans ||--o{ provider_plan_selections : prices
  providers |o--o{ charging_sessions : bills
  charging_plans |o--o{ charging_sessions : prices
  provider_plan_selections |o--o{ charging_sessions : links
```

The optional links reflect the two [session modes](#session-identity).
A stored row in `charging_plans` represents one [tariff version](tariffs.md).

## Local and remote tables

[ADR 002](../adr/002-dexie-offline-first.md) explains the choice of Dexie.

| Concept | Local Dexie | Remote Supabase | Important behavior |
| --- | --- | --- | --- |
| Provider | `providers` | `providers` | User-owned, unique active name, soft-deleted; names are trimmed and nonblank, at most 120 Unicode characters, and contain no control characters. The contract is enforced before local persistence and by Supabase. |
| Tariff version | `charging_plans` | `charging_plans` | Half-open date-bounded pricing version; non-deleted same-name versions cannot overlap, and at most one non-deleted positive monthly-fee version can be active at a time per user/provider |
| Tariff selection | `provider_plan_selections` | `provider_plan_selections` | Validity history with a price snapshot; replayed by the outbox but not initially hydrated |
| Charging session | `sessions` | `charging_sessions` | Plan session linked to a saved provider and plan, or unlinked ad-hoc session with billing-provider, optional CPO, and price snapshots |
| Pending mutation | `sync_outbox` | None | Local-only durable replay queue with action, payload, timestamps, retry metadata, and error state |
| Provider reconciliation | `provider_reconciliations` | None | Durable evidence of completed [provider conflict recovery](offline-sync.md#provider-conflict-recovery) |

A [fresh download](offline-sync.md#remote-refresh) restores uploaded providers,
tariff versions and sessions. Receipts retain snapshots and selection IDs.
The download omits tariff selection history, unsent changes, retry metadata
and local reconciliation evidence.

Shared UUIDs identify the same domain rows locally and remotely. Supabase RLS restricts every remote domain table to `auth.uid() = user_id`, as recorded in [ADR 004](../adr/004-supabase-auth-and-rls.md).

## Session identity

Charging sessions use a mode-discriminated identity contract. Plan sessions require a saved `provider_id` and `tariff_plan_id` and cannot carry ad-hoc pricing. Ad-hoc sessions require `provider_id`, `tariff_plan_id`, and `plan_selection_id` to be null; their nonblank `provider_name_snapshot` is the billing provider, while `ad_hoc_pricing.cpoName` is optional charging-station-operator context. Saving an ad-hoc session does not create a provider, charging plan, or tariff selection row. The mode/linkage invariant is represented by the local discriminated union, validated during download and provider conflict recovery, and enforced by Supabase constraints.

## Adding or changing a field

Each table has a [typed field definition](../../src/features/offline-sync/model/remoteRowMapping.ts).
Classify every new row field for decoding, upload and recovery comparison,
including optional fields and fields specific to one session mode. Type checking
requires these decisions and checks the explicit decoders and encoders. It
cannot detect a column added only to the server schema.

The definitions supply both the selected columns and the fields recovery
compares. Exclude local `pricing_context` and generated `valid_period` from both
sets and from uploads. Verify missing values and explicit nulls separately in
the [round trips](../../src/features/offline-sync/model/remoteRowMapping.test.ts).

| Concern | Where |
| --- | --- |
| Local type, plus a new Dexie version for an index or backfill | [`db.ts`](../../src/infra/db/db.ts) |
| Column, constraint and default | [`schema.sql`](../../supabase/schema.sql) |
| Input, validation and edits | [`SessionForm`](../../src/features/charging-sessions/components/SessionForm.tsx) and [`sessionService`](../../src/features/charging-sessions/services/sessionService.ts). New and repriced receipts are built field by field. |
| Remote table name, selected columns, row decoding and upload payload | [`remoteRowMapping`](../../src/features/offline-sync/model/remoteRowMapping.ts) |
| Download ownership checks and local writes | [`syncEngine`](../../src/features/offline-sync/services/syncEngine.ts) |
| Recovery validation of related records and comparison with local rows | [`providerConflictRecoveryService`](../../src/features/offline-sync/services/providerConflictRecoveryService.ts) and [`providerConflictRecoveryRemoteRows`](../../src/features/offline-sync/services/providerConflictRecoveryRemoteRows.ts) |
| Sample data | [`seed-data.ts`](../../src/mocks/seed-data.ts) and [`seed.sql`](../../supabase/seed.sql) |

Download and recovery share decoders for providers, tariff versions and sessions.
Recovery also decodes tariff selections. The decoders check identifiers,
names, dates, required amounts and tariff selection price snapshots. Session
decoding also checks the charging type, session mode, plan links and ad-hoc
pricing, and that any price snapshot is an object. The decoders discard extra
columns and accept Date objects, `YYYY-MM-DD` dates and complete ISO or
PostgreSQL timestamps. A calendar date means midnight UTC. A string with a time
must carry `Z` or a numeric offset, so it denotes the same instant on every
device. The decoders reject times without a zone, impossible calendar days,
hour 24 and stray text. Offsets and fractional seconds remain in the original
review fields.
A missing or null deletion marker becomes
`undefined`, so a later upload omits it. A missing or null tariff end date becomes
`null`. Cleared optional prices, notes and affiliation become `undefined`.
Zero prices and nested snapshot values survive. Recovery separately keeps the original
selected values for [stale review checks](offline-sync.md#provider-conflict-recovery).

Session history retains the original links and pricing snapshots, including
an empty `price_snapshot` object. The decoder derives `pricing_context` as
`ad_hoc` for one-off receipts. For plan sessions it compares the applied price
per kWh with the stored domestic and roaming prices of the charging type. If
exactly one matches, that is the choice. Otherwise it stays undefined, which
the app handles as domestic
([ADR 015](../adr/015-remote-row-mapping.md#reading-rows)).
A null tariff name or selection ID stays null. Missing or null measurements
are unavailable locally, while recorded zeros remain zero. Nested pricing
values are preserved.

An upsert leaves an omitted column unchanged, so a value the driver can clear
must be uploaded as `null`. Tariff and session uploads do this. Leave
`deleted_at` omitted, because a `null` would revive a record deleted elsewhere.
A session cleared and uploaded before this rule applied to sessions can still
hold the old value remotely, and a download can bring it back. Clearing it
again removes it.

### Rolling out a remote change

`schema.sql` provisions a new project. Do not run it against an existing one,
even though parts of it can be rerun. The repository has no incremental
migrations. A change to an existing project needs its own reviewed statements
and separate authorization, as in the
[runbook](../infrastructure-runbook.md#provision-supabase).

Apply an added column before releasing code that uses it, because downloads and
uploads name it. [Older open pages](../architecture.md#app-delivery-and-updates)
keep uploading without it, so make it nullable or give it a default.

## Units and snapshots

Money values, including session totals and per-kWh prices, are integer cents. Energy values are decimal kWh. Timestamps are stored as UTC-capable instants; charging-plan validity uses date values. Optional measurements remain absent when unknown rather than being converted to zero. Session pricing snapshots preserve historical display and calculation inputs even when plans later change or are deleted; see [ADR 006](../adr/006-tariff-snapshots.md).

## Code and tests

- [Dexie versions and cleanup](../../src/infra/db/db.ts) · [tests](../../src/infra/db/db.test.ts)
- [Outbox entries](../../src/infra/db/outbox.ts) · [tests](../../src/infra/db/outbox.test.ts)
