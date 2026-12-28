# Offline synchronization

[Architecture overview](../architecture.md)

## Local Write Path

User-visible mutations are local-first:

1. A form or application action invokes a feature service.
2. The service validates and prepares the domain record, including ownership, timestamps, soft-delete state, and pricing snapshots where applicable. Tariff creation may also stage a new provider; `TariffList` assigns the same authenticated user and generated provider ID to both records.
3. A single Dexie transaction writes the domain table and a complete replay payload to `sync_outbox`. Session saves can update `sessions`, `provider_plan_selections`, and their outbox entries in the same transaction. As a specific subcase, staged provider-and-tariff creation covers `providers`, `charging_plans`, and `sync_outbox` in one transaction, writes the provider row and outbox entry before the tariff, rolls back on any local failure, and surfaces local duplicate names for selecting the matching provider instead.
4. Dexie commits locally without waiting for connectivity. Hooks backed by `useLiveQuery` react to the committed local state, so the UI updates immediately and can mark pending session rows from the outbox.
5. The sync runtime subscribes to committed outbox insertions and requests an outbox pass after the transaction completes.
6. The sync engine replays ready payloads to Supabase with idempotent upserts. It removes an outbox row only after Supabase accepts it.

Deletes are soft deletes: services set `deleted_at`, store the changed row locally, and queue the full payload. Active queries filter those rows out while the deletion marker remains available for remote replay.

This is “optimistic” from the user's perspective because remote persistence is deferred, but the UI observes a successful local commit rather than an uncommitted in-memory guess. The authoritative implementation is in the [charging-session service](../../src/features/charging-sessions/services/sessionService.ts), [charging-plan service](../../src/features/charging-plans/services/planService.ts), and [provider service](../../src/features/charging-plans/services/providerService.ts). The charging-plan service writes every tariff change through the [tariff timeline module](../../src/features/charging-plans/services/tariffTimeline.ts), which saves versions and their queue entries in one transaction.

## Reads, Hydration, and Reconciliation

### Local reads

Domain screens read from Dexie. Feature hooks scope records to the authenticated `user_id`, omit soft-deleted rows, and use `useLiveQuery` where the UI must react to local writes or hydration. Analytics consumes the same local session stream, so it remains available offline and includes unsynchronized local sessions.

### Authenticated synchronization

[`App`](../../src/app/App.tsx) starts the sync runtime only for an authenticated user.
The runtime hydrates on startup and processes the outbox even after a failed
pull. Browser `online` events and committed outbox insertions request another
pass. Returning to the app while online repeats the pull and then the replay, so
changes from other devices arrive without a reload. If the app reopens offline,
the next pass repeats the pull. Overlapping triggers coalesce into one rerun. An
explicit retry requests a sync pass. After successful hydration, that pass can
replay queued writes without another download. If hydration fails or replay detects a missing
local session receipt, the next pass repeats the pull.

Hydration and outbox replay require the browser's Web Locks API to hold a
database-scoped cross-runtime exclusion lock. If the lock is unavailable, sync
logs `SyncExclusionUnavailableError` and skips both operations for that cycle;
local writes continue to persist in Dexie and remain queued in the outbox. See
[sync exclusion troubleshooting in the infrastructure
runbook](../infrastructure-runbook.md#sync-exclusion-unavailable).

Runtime disposal aborts later synchronization phases and local bookkeeping after asynchronous boundaries. Sign-out waits for the disposed runtime's active pass to quiesce before atomically clearing local user data, so a delayed hydration response cannot repopulate Dexie after logout cleanup.

An eligible terminal provider-name conflict has an explicit recovery path rather
than automatic replay repair. Preparation reads the owner-scoped local graph and
uses the authenticated, RLS-protected client to find exactly one active canonical
provider; confirmation refreshes that preflight. Confirmation first pauses local
sync runtimes, then takes the database-scoped Web Lock also used by hydration and
outbox replay. Its one Dexie transaction upserts the canonical provider, rebinds
the safe local graph, rewrites affected payloads, removes the eligible terminal
provider item, and removes the staged provider last. Local plan, selection, and
plan-mode session writers validate their referenced same-user provider in their
own transactions, so a stale writer cannot recreate a staged reference. The
full recovery contract, including blocked and retryable outcomes, is in
[ADR 010](../adr/010-provider-conflict-reconciliation.md).

The recovery database upgrade adds local-only durable completion evidence. It is
a forward-only runtime floor: the upgrade closes open older Dexie connections,
but an older bundle can subsequently reopen the database and is unsupported.
Rollback may disable recovery UI and service entry points, but retains the
upgraded database, replay guards, and local-writer guards; forward repair is
required after recovery has been used.

Initial hydration pulls `providers`, `charging_plans`, and remote `charging_sessions` without clearing local tables or the outbox. The engine handles remote error responses, validation and local write failures per table. There is no general multi-writer merge.

Provider refresh applies only the authenticated owner's rows. After download,
one abortable transaction checks local ownership and the outbox before writing.
It skips IDs held by another owner or covered by this owner's queued provider
writes, even if the local row is missing. Other IDs can refresh, including a
canonical provider with the same name. Tariff references stay unchanged until
explicit conflict confirmation. A pending tariff alone does not prevent refresh
after the last provider write is acknowledged. See
[ADR 005](../adr/005-outbox-sync-strategy.md#provider-reconciliation).

Tariff refresh checks local ownership and pending changes in the same abortable
transaction that writes downloaded versions. A queued insert, edit or deletion
protects the owner's latest local version, even while an upload is delayed,
blocked or awaiting recovery. Other versions continue to refresh. See
[ADR 005](../adr/005-outbox-sync-strategy.md#tariff-version-reconciliation).

A tariff upload is a complete row. Cleared prices, notes and affiliation are sent
as `null`, because an upsert leaves omitted columns unchanged. Affiliation text
travels in a JSON wrapper, described in
[ADR 014](../adr/014-affiliation-wire-format.md). A queued change that the server
refused for plain affiliation text is uploaded again.

`provider_plan_selections` can be written locally and replayed remotely, but the current initial hydration does not pull that table. Charging sessions retain selection identifiers and immutable price/name snapshots needed for historical rendering. This limitation and retry behavior are documented in [ADR 005](../adr/005-outbox-sync-strategy.md).

### Pending charging sessions

The [sync engine](../../src/features/offline-sync/services/syncEngine.ts) validates
and normalizes the entire session response before opening a short, abortable
Dexie write transaction over `sessions` and `sync_outbox`. It reads pending
session IDs for the authenticated owner and checks local ownership in that
transaction. It writes only the owner's unprotected receipts and never overwrites
another owner's row. Any queued insert, edit or soft delete protects the latest
local receipt, including during backoff, dependency waits and terminal failures.
An active download therefore cannot make a pending deletion visible again.
Hydration leaves queue payloads and retry metadata intact.

Each pass takes a snapshot of the durable queue. It orders the owner's writes
to each session by original queue timestamp, then outbox ID. It assumes the
device clock preserves that order. If a write is delayed or waiting for a parent, later
writes to that session wait too, even if they no longer reference that parent.
Independent eligible work can proceed. When the parent clears, the worklist can
revisit the session in the same pass. Only successful acknowledgement of the
current entry releases its successor, which must still pass its own checks.
Writes committed during replay enter the next pass.

Replay checks the queued attempt and local owner before sending. Network waits
stay outside Dexie. A separate abortable write transaction checks the local
owner and matches the queue ID, table, action, original timestamp and canonical
full payload again before deleting the accepted entry or recording a failure.
A stale result changes nothing. Acknowledgement never copies an older upload
back into the receipt, so an edit committed during upload survives.

If a queued session has no local receipt for that owner, sync retains the
evidence and reports `missing_local_session` through the Sessions warning.
This check covers empty downloads and loss during upload. Sync neither
reconstructs the receipt nor consumes the entry. Resolution requires explicit
recovery.

The shared Web Lock spans the request, local application and replay. A second
runtime must wait for that cycle to finish before starting its pull. This
prevents an earlier response from landing after another runtime acknowledges
the upload. A new request after acknowledgement can still return stale data.

### Local provider-plan selection history

Covering-selection lookup uses half-open intervals and chooses across all plans
by `valid_from DESC, id DESC` before checking plan compatibility. Session
persistence works out the selection inside its Dexie transaction, after
rechecking that the tariff version still applies (see [Save validation](sessions.md#save-validation)).
A compatible row is reused; otherwise captured session pricing supplies a
provisional selection. The stored session and its queued payload use the same ID.

Local event insertion fits between the preceding and following events. It only
shortens existing ends, preserves finite closures, and retains tombstones as
boundaries. Equal-start losers remain stored with zero-length intervals and
stable IDs. Mutations refuse malformed or overlapping legacy history rather
than silently repairing it. Selection writes and their outbox entries remain
atomic, including when composed with session persistence.

An unchanged-pricing historical edit retains the stored selection ID, names,
price snapshot and applied prices without resolving selection history. It can
recalculate quantity-based cost from the stored price even when the selection
row is unavailable locally. Remote replay, selection hydration and cross-device
convergence remain outside these local guarantees. [ADR 012](../adr/012-provider-plan-selection-reconstruction.md) records the accepted same-user continuity requirement and its acceptance boundary.

### Retry and failure behavior

Outbox processing derives parent dependencies from durable queue state and uses a
fixed-point worklist. Charging plans wait for provider inserts, selections wait
for provider and plan inserts, and plan-mode sessions wait for provider, plan
and any referenced selection inserts. This applies to insert, update and
soft-delete upserts. Terminal parents keep descendants blocked until repair.
Recognized provider-name and charging-plan overlap conflicts permit independent
work. Other terminal entries, including terminal sessions, stop the pass even
when the entry itself is waiting. A new retryable failure also stops the pass
and records the retry count, last attempt, next eligible attempt and last error.
Backoff starts at one minute and caps at fifteen minutes. A future runtime
trigger or explicit request starts the next eligible pass. There is no dedicated
retry timer. The [recovery banner](#upload-recovery-banner) has a timer that only
refreshes its guidance.

While a tariff version change waits for its retry, later version changes of the
same provider wait too, across all of its tariffs. Otherwise the older change
would upload last and undo the newer one. Plan selections wait only for earlier
changes to the same selection. Other providers and selections continue. A
rejected overlap holds nothing up, so a correction can replace it, even in the
pass that rejected it. Neither does a waiting change that is also blocked by a
parent, because a rejected parent may never be released. Providers have no such
order because the app cannot edit them after creation.
[ADR 005](../adr/005-outbox-sync-strategy.md) records the reasons.

Database constraint failures are non-retryable. Sync distinguishes a same-name
version conflict ("Tariff validity overlaps with an existing active version for
this provider and name") from a provider-level paid conflict ("Paid tariff
validity overlaps with another active paid tariff for this provider"). Both
known remote charging-plan overlap conflicts remain queued for manual
resolution and are item-local, so later ready work can continue. A conflicting
ad-hoc save is rejected locally before it writes either a session or an outbox
row; its billing-provider field receives the separate, field-specific guidance.
Other blocking failures stop the current pass to avoid replaying dependent
writes out of order.

### Upload recovery banner

The [banner](../../src/app/UploadRecoveryBanner.tsx) explains unsent work on every
authenticated page. Its facts come from the owner's outbox through
`describeUploadRecovery` in the [sync engine](../../src/features/offline-sync/services/syncEngine.ts),
which follows the same dependency and terminal boundaries as replay. Sign-out
guidance uses the same boundaries. Neither shows stored errors or queued values.

- A first retryable failure stays quiet during its delay. When the delay ends,
  the banner offers Retry sync if the device is online. While offline, only a
  short note appears until an upload has failed at least twice.
- After a second failure the banner shows the earliest permitted retry time.
  Reaching that time updates the guidance but never starts a pass.
- A retryable failure ends its pass, so later independent work may not have been
  tried. Once an upload has failed at least twice, Retry sync is also offered
  for that work while the failed upload keeps its delay.
- Terminal failures and tariff overlaps appear at once, without a retry for the
  affected entry. Typed provider conflicts keep their review. If the check for
  ready work finds a missing receipt, the banner reports it as blocked.
- An unreadable queue or unexpected ownership is reported as unknown. Check
  again only rereads local state. A failed download is reported separately.

Retry sync goes through `retryPendingUploads` in the
[runtime](../../src/features/offline-sync/services/syncRuntime.ts). It rechecks
connectivity, Web Locks, the session, queue ownership and eligibility, then
requests one ordinary pass. Requests during a running pass join a single rerun.
A request alone never clears an entry.
