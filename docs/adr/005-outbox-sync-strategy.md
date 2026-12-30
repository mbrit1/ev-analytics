# ADR 005: Outbox Pattern and Sync Strategy

## Status

Accepted.

[ADR 013](./013-local-data-ownership-and-safe-sign-out.md),
amended 2026-12-23, introduces a pending-work check before
explicit sign-out.

The previously proposed lifecycle admission requirements have
been deferred. Authenticated startup, synchronization triggers,
outbox processing, runtime disposal and the existing completion
barrier remain unchanged.

## Date

2026-05-14

## Last updated

2026-12-30

## Context

The application must allow charging data to be created and edited without connectivity. Local changes must survive reloads and eventually reach Supabase without making the UI wait for a network request. Remote data must also hydrate the local store after authentication.

## Decision

Use Dexie as the local source for domain data and a transactional outbox for remote synchronization.

### Local mutations

- A synchronizable mutation writes the domain row and a full replay payload to `sync_outbox` in the same Dexie transaction.
- Creating a tariff with a staged provider uses one local transaction covering `providers`, `charging_plans`, and `sync_outbox`; provider insertion and its outbox entry precede the dependent tariff entry, and any local failure rolls back the transaction.
- The outbox supports `providers`, `charging_plans`, `provider_plan_selections`, and local `sessions`. Local sessions map to the remote `charging_sessions` table.
- Outbox actions are recorded as `INSERT`, `UPDATE`, or `DELETE` for intent and diagnostics. Remote replay uses idempotent Supabase `upsert` operations for every action.
- Deletions use a `deleted_at` soft-delete marker and replay the complete row so the deletion state reaches Supabase.
- Domain UI reads local Dexie state, including unsynchronized changes, instead of waiting for Supabase.

### Authenticated sync runtime

- Synchronization runs only while a user is authenticated.
- On authenticated startup, the runtime attempts hydration and then processes the outbox even if hydration failed.
- An explicit retry requests a sync pass. After successful hydration, the runtime can replay queued writes without another download. If hydration fails or replay detects a missing local session receipt, the next pass repeats the pull.
- Browser `online` events and committed outbox insertions request another run.
- Returning to the app requests another pull and replay. While offline, both wait for the next trigger.
- Only one run may execute at a time. Triggers received during a run are coalesced into one subsequent pass.
- Disposing the authenticated runtime removes its listeners, aborts later phases and local bookkeeping after asynchronous boundaries, and exposes a completion barrier that logout awaits before clearing Dexie.
- Hydration, replay, and explicit provider-conflict confirmation share a database-scoped Web Lock. Confirmation pauses active local runtimes before acquiring the lock and resumes their coalesced work afterward.

### Initial hydration

- Initial hydration pulls `providers`, `charging_plans`, and `charging_sessions` from Supabase.
- Hydration is additive: it does not clear local tables or pending outbox entries first.
- A failed table pull is logged and does not prevent the remaining tables from hydrating.
- `provider_plan_selections` are synchronized through the outbox but are not part of the current initial pull. Sessions preserve the selected plan and price snapshots required for historical display.

### Provider reconciliation

A driver can save a new provider and its first tariff during a download.
After the response arrives, apply only the authenticated owner's providers.
Use one short Dexie transaction over `providers` and `sync_outbox` to check
local ownership, read the current queue and write eligible rows. Cancellation
rolls back the batch.

Skip IDs held by another local owner and IDs with any queued provider write
for this owner, including delayed, blocked or rejected writes. Leave a missing
local provider absent. A different owner's queue entry or a pending tariff
alone does not protect a provider. After the last provider write is
acknowledged, the next download can replace the row even with an older timestamp.

A canonical provider with the same normalized name and a different ID can
refresh alongside the staged provider. Refresh leaves tariff references,
queued payloads and retry metadata intact. Rebinding requires explicit
confirmation under [ADR 010](./010-provider-conflict-reconciliation.md).

### Tariff version reconciliation

A driver can save a price while the download is in progress. After the network
request, apply the owner's tariff versions in one abortable Dexie transaction
over `charging_plans` and `sync_outbox`. Skip IDs held by another local owner
and IDs with any queued tariff change for this owner, including soft deletes,
delayed retries, blocked dependencies and terminal failures. Preserve the local
version and the queue entry independently. Other versions of the same tariff
can still refresh.

The runtime holds the shared database lock across download, application and
replay. Once the last pending change is acknowledged, a new download can
replace that version even if the server still returns an older price.

### Session reconciliation

A successful upload alone cannot protect an offline correction. If a stale
download replaces the local receipt, the next edit can send the stale fields
back to the server. Likewise, an older retry can undo a newer accepted edit.
Keep the latest committed local receipt and preserve delivery order for each
authenticated owner and session ID.

- Validate and normalize the session response before one abortable Dexie transaction reads both `sessions` and `sync_outbox` and writes eligible receipts. Skip foreign rows, local ownership collisions and any ID with an owned session mutation pending replay or explicit recovery. This includes inserts, edits and tombstones in every retry state.
- Keep network waits outside Dexie. Check the exact attempt and local owner before upload and again in the transaction applying its result. Match outbox ID, table, action, original timestamp and canonically serialized full payload. Ignore changed or removed attempts. A successful acknowledgement removes only that entry and never writes an upload back over a newer local edit.
- Retain evidence if the local receipt is missing or belongs to someone else. Report `missing_local_session` through existing sync status even on an empty pull or if the receipt disappears during upload. Never reconstruct a receipt from a queued payload.
- Hold the shared database lock from fetch through application and replay. A competing runtime must finish applying its earlier pull before another runtime can acknowledge a write. A fresh request after acknowledgement can still return old data.

### Outbox replay and failures

- Each pass considers only entries of the signed-in owner, for every table. Entries of another or unknown owner stay queued and unchanged, and never hold up or release this owner's work. Another owner's entries can upload once that owner signs in again.
- Each pass reads a snapshot of those entries by original timestamp, breaking ties by outbox ID. For each owned session, only the first outstanding mutation may upload. After exact acknowledgement the next mutation can run in the same pass if eligible. It must satisfy its own retry and dependency checks. New writes enter a later pass.
- Future `next_attempt_at` values and pending parent inserts hold all later mutations for that session. Independent eligible work can continue. A terminal session stops the pass until explicit resolution, even if an earlier mutation already holds that session.
- A tariff version change waiting for its retry holds all later version changes of the same provider. Ordering each version on its own is not enough: extending one version could pass the waiting deletion of the next and be rejected as an overlap, and a paid-tariff switch changes two tariffs at once. The accepted cost is that one delayed upload holds up that provider's other tariff changes.
- A plan selection change waiting for its retry holds later changes to the same selection only. Supabase has no constraint between selections, so they need no shared order.
- Only changes waiting for a retry hold up later ones. A change rejected as an overlap does not, so a correction can still replace it. Neither does a waiting change that is also blocked by a parent, because a rejected parent may never be released.
- Providers are not ordered this way. The app cannot edit a provider after creating it, so no newer change exists that an older one could undo. Add an order if provider editing is introduced.
- A successful item is removed from the outbox only after Supabase accepts it.
- Replay derives a durable dependency graph and runs a fixed-point worklist. Charging plans wait for provider inserts, selections wait for provider and plan inserts, and plan-mode sessions wait for provider, plan and any referenced selection inserts. This applies to inserts, updates and soft-delete upserts. Terminal parents keep descendants blocked.
- Provider and tariff upserts are separate remote operations, so Supabase may temporarily contain the provider without its tariff. The recognized canonical provider-name `23505` conflict is terminal and never auto-rebinds. Its typed, explicit, authenticated local recovery path is defined by [ADR 010](./010-provider-conflict-reconciliation.md); generic or legacy terminal conflicts remain for explicit resolution.
- Retryable failures remain queued with `retry_count`, `last_attempt_at`, `next_attempt_at`, and `last_error`. Retry delay grows exponentially from one minute and is capped at fifteen minutes.
- A retryable failure stops the current pass because later writes may depend on it. A future runtime trigger starts another eligible pass; there is no dedicated wake-up timer for `next_attempt_at`.
- Database check and exclusion-constraint failures are marked non-retryable with no next retry time. Recognized charging-plan overlap and provider-name conflicts allow unrelated ready work to continue. Other terminal failures stop the pass.

## Consequences

- **Offline resilience:** Data entry remains available without a network connection, and pending writes persist across reloads.
- **Responsive UI:** User workflows observe local state immediately rather than waiting on Supabase.
- **Idempotent replay:** Stable row identifiers and remote upserts make repeated delivery safe from duplicate rows.
- **Observable failure state:** Retry timing and error metadata can be surfaced by sync-status UI and used for diagnosis.
- **Eventual consistency:** Remote state may lag local state until a qualifying runtime trigger processes eligible work.
- **Ordering trade-off:** The fixed-point worklist preserves durable parent-child ordering while allowing unrelated ready work and explicitly item-local overlap conflicts to continue. A terminal dependency remains a replay boundary until repaired.
- **Conflict limitations:** The strategy does not provide a general multi-writer merge algorithm; the product remains private and single-user, and constraint conflicts require explicit resolution.
- **Hydration limitation:** Initial pull does not currently hydrate `provider_plan_selections`; adding it requires corresponding remote selection, normalization, and tests. [ADR 012](./012-provider-plan-selection-reconstruction.md) records the accepted continuity requirement and pending remote implementation boundary.
