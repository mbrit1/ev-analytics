# Offline synchronization

[Architecture overview](../architecture.md)

Local commits and remote acknowledgements are separate events. For a stuck
upload, start with [retry rules](#retry-and-failure-behavior). For a value
that changed after a download, check [remote refresh](#remote-refresh) and
[pending sessions](#pending-charging-sessions).

## Local write path

A successful session save has two stages. The local transaction finishes
even without connectivity. The later upload requires an authenticated runtime.

```mermaid
sequenceDiagram
  participant UI as Session form
  participant Service as Session service
  participant DB as Dexie
  participant Sync as Sync runtime
  participant Remote as Supabase
  UI->>Service: Submit priced receipt
  Service->>DB: Save selection if needed, receipt and outbox entries
  DB-->>UI: Live query observes local commit
  DB-->>Sync: Committed outbox insertion requests a pass
  alt Eligible delete without a valid deletion date
    Sync->>DB: Retain the entry and record a terminal failure
  else Eligible for upload
    Sync->>Remote: Attempt upsert
    alt Accepted
      Remote-->>Sync: Acknowledge upload
      Sync->>DB: Remove matching entry after recheck
    else Retryable failure
      Sync->>DB: Keep entry and record next retry time
    else Provider name conflict or failed check or overlap constraint
      Sync->>DB: Keep entry and mark it as not retryable
    end
  else Delayed or blocked
    Note over DB: Keep pending entries
  end
```

The [session service](../../src/features/charging-sessions/services/sessionService.ts)
checks the provider reference for plan receipts and preserves the original
price snapshot on edits that keep the pricing unchanged.
One transaction covers `sessions`, any `provider_plan_selections` changes and
complete replay payloads in `sync_outbox`. Live queries can mark pending rows.
An upload uses an idempotent upsert. A failed local transaction saves nothing.

A committed outbox insertion can trigger an upload attempt even offline.
A network failure can start [backoff](#retry-and-failure-behavior), so an
immediate reconnect may find the entry still waiting for its retry time.

For a new provider and tariff, [TariffList](../../src/features/charging-plans/components/TariffList.tsx)
assigns the same owner and generated provider ID to both. It calls
[`changeTariff`](tariffs.md#transaction-checks), which writes the
provider and its outbox entry before the tariff and its entry. A local duplicate
name lets the user select the existing [provider](../../src/features/charging-plans/services/providerService.ts).

Services soft-delete a row by setting `deleted_at`, saving the changed row
locally and queuing the full payload. Active queries filter out deleted rows.
Replay sends a valid original deletion date on any action. An older insert or
update with a missing, undefined, null or invalid marker omits that column so
it cannot undo a deletion made on another device. The rest of the edit still
uploads, and its entry is removed once accepted. This applies to providers,
tariff versions, selections and both session modes, including payloads rebuilt
by provider recovery. Only the upload changes. Acknowledgement still compares
the complete original queue entry, including the presence of `deleted_at`.

## Reads, hydration and reconciliation

### Local reads

Domain screens read from Dexie. Feature hooks scope records to the authenticated `user_id`, omit soft-deleted rows, and use `useLiveQuery` where the UI must react to local writes or hydration. Analytics consumes the same local session stream, so it remains available offline and includes unsynchronized local sessions.

### Authenticated synchronization

[`App`](../../src/app/App.tsx) starts the sync runtime only for an authenticated user.
Overlapping requests coalesce into one rerun. During a pass, replay can
still proceed after a failed download.

```mermaid
flowchart TD
  Pass[Requested pass] --> Support{Web Locks supported?}
  Support -->|No| Stop[Skip cycle and retain queue]
  Support -->|Yes| Lock[Wait for the exclusive lock]
  Lock --> Pull{Download needed?}
  Pull -->|Yes| Hydrate[Refresh selected tables]
  Pull -->|No| Replay[Process eligible uploads]
  Hydrate -->|Success or failure| Replay
```

| Trigger | Download behavior |
| --- | --- |
| Authenticated startup | Pull before replay. |
| App becomes visible again | Pull again if online. Offline, mark the next pass for a pull. |
| Online event, committed insertion or explicit retry | Request a pass. A successful prior hydration allows replay alone. |
| Failed hydration or missing local session during replay | Require a pull on the next pass. |

Hydration and outbox replay require the browser's Web Locks API to hold a
database-scoped cross-runtime exclusion lock. A pass waits while another runtime holds it. If
the browser has no Web Locks API, sync
logs `SyncExclusionUnavailableError` and skips both operations for that cycle;
local writes continue to persist in Dexie and remain queued in the outbox. See
[sync exclusion troubleshooting in the infrastructure
runbook](../infrastructure-runbook.md#sync-exclusion-unavailable).

Runtime disposal aborts later synchronization phases and local bookkeeping after asynchronous boundaries. [Sign-out](authentication.md#sign-out-isolation) waits for the disposed runtime's active pass to quiesce before atomically clearing local user data, so a delayed hydration response cannot repopulate Dexie after logout cleanup.

### Provider conflict recovery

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

Preparation and confirmation check the entire provider response before using a
match. A malformed row, a foreign owner or a changed account blocks recovery
without changing local data. A network failure during a provider request or
an authentication check allows a retry. A missing session blocks recovery.
Two distinct active providers matching the same name are a separate ambiguity.

Preparation and both confirmation checks compare the original values and key
presence of the selected server fields. A timestamp written differently or a
missing field returned as `null` requires a fresh review. Extra columns are
ignored. Recovery uses decoded rows to check whether the records fit together
and keeps the deterministic serialization of local rows and queued writes.
See [ADR 015](../adr/015-remote-row-mapping.md#detecting-a-stale-review).

The recovery database upgrade adds local-only durable completion evidence. It is
a forward-only runtime floor: the upgrade closes open older Dexie connections,
but an older bundle can subsequently reopen the database and is unsupported.
Rollback may disable recovery UI and service entry points, but retains the
upgraded database, replay guards, and local-writer guards; forward repair is
required after recovery has been used.

### Remote refresh

Initial hydration pulls `providers`, `charging_plans`, and remote `charging_sessions` without clearing local tables or the outbox. The engine handles remote error responses, validation and local write failures per table. There is no general multi-writer merge.

Provider refresh requires an array, which may be empty. It checks each owner
ID before skipping foreign rows and rejects repeated IDs across the response,
even on identical rows. A malformed owned row fails the provider table before
any write. Tariffs and sessions can still refresh. Provider download diagnostics
identify only the table, failure category and relevant field. Recovery logs the
same diagnostic when a provider response is malformed.

One abortable transaction checks local ownership and the outbox before writing.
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

The [mapping module](../../src/features/offline-sync/model/remoteRowMapping.ts)
derives selected columns, upload types and recovery comparison fields from
one definition per table. Recovery decides whether decoded values are compatible.
For example, a missing end date compares equal to `null`, while the encoder
omits an undefined end date and sends an explicit `null`. Download and recovery share the
provider, tariff version and session decoders. Only recovery reads tariff selections.
A malformed response, invalid owner or duplicate ID fails the affected download
before any rows in that batch are written. Recovery blocks at preparation or
confirmation and can be retried after correction. See [ADR 015](../adr/015-remote-row-mapping.md).

A tariff upload is a complete row. Cleared prices, notes and affiliation are sent
as `null`, because an upsert leaves omitted columns unchanged. Affiliation text
travels in a JSON wrapper, described in
[ADR 014](../adr/014-affiliation-wire-format.md). A queued change that the server
refused for plain affiliation text is uploaded again.

A session upload is a complete row too: cleared measurements, notes and applied
prices are sent as `null`. Changes already queued are converted the same way
when they upload. Sessions uploaded before this are not repaired automatically.
See [adding or changing a field](data-model.md#adding-or-changing-a-field).

`provider_plan_selections` can be written locally and replayed remotely, but the current initial hydration does not pull that table. Charging sessions retain selection identifiers and immutable price/name snapshots needed for historical rendering. This limitation and retry behavior are documented in [ADR 005](../adr/005-outbox-sync-strategy.md).

### Pending charging sessions

The [sync engine](../../src/features/offline-sync/services/syncEngine.ts) validates
the entire session response before filtering by owner. An empty array is valid.
Even a malformed foreign receipt fails the session download. Recovery accepts
only plan sessions belonging to the authenticated owner. It checks compatibility
using the decoded receipts and keeps the original selected fields for review.

After validation, the engine opens a short, abortable Dexie write transaction
over `sessions` and `sync_outbox`. It reads pending
session IDs for the authenticated owner and checks local ownership in that
transaction. It writes only the owner's unprotected receipts and never overwrites
another owner's row. Any queued insert, edit or soft delete protects the latest
local receipt, including during backoff, dependency waits and terminal failures.
An active download therefore cannot make a pending deletion visible again.
Hydration leaves queue payloads and retry metadata intact.

### Session replay order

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

### Local tariff selection history

The app stores [tariff selections](../../GLOSSARY.md#tariffs) in
`provider_plan_selections`. They describe session history, not subscriptions.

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

For when Retry also downloads changes, see the [sync triggers](#authenticated-synchronization).
A successful initial download allows replay alone. A failed download or a
[missing receipt during replay](#session-replay-order) requires a fresh pull
on the next pass.

Replay is limited to the signed-in owner. Queued changes of another owner, or
without a known owner, are not sent and keep their payload and retry details.
They do not affect the order of this owner's uploads. Another owner's changes can
upload once that owner signs in again. While any such change is queued, the
[recovery banner](#upload-recovery-banner) reports the queue as unknown and
[sign-out](authentication.md#sign-out-isolation) stays blocked.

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
would upload last and undo the newer one. Tariff selections wait only for earlier
changes to the same selection. Other providers and selections continue. A
rejected overlap holds nothing up, so a correction can replace it, even in the
pass that rejected it. Neither does a waiting change that is also blocked by a
parent, because a rejected parent may never be released. Providers have no such
order because the app cannot edit them after creation.
[ADR 005](../adr/005-outbox-sync-strategy.md) records the reasons.

Before sending an eligible delete, replay checks for a valid `deleted_at`.
It accepts a valid `Date` or a serialized calendar date or timestamp with an
explicit time zone. A missing, null or invalid date stops replay before any
upsert for that entry. The original delete stays queued with a validation
error and no retry time. The log names only the table and the reason. Later
writes remain blocked across retries and reloads until the failure is
resolved. See [ADR 015](../adr/015-remote-row-mapping.md#uploading-rows).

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

## Code and tests

- [Upload recovery banner](../../src/app/UploadRecoveryBanner.tsx) · [retry and missing receipt tests](../../src/app/App.uploadRecovery.test.tsx)
- [Pass triggers and hydration state](../../src/features/offline-sync/services/syncRuntime.ts) · [tests](../../src/features/offline-sync/services/syncRuntime.test.ts)
- [Remote row round trips and validation](../../src/features/offline-sync/model/remoteRowMapping.test.ts)
- [Remote tables, columns and upload payloads](../../src/features/offline-sync/model/remoteRowMapping.ts) · [wire format tests](../../src/features/offline-sync/services/syncEngine.test.ts)
- [Refresh, replay and failure handling](../../src/features/offline-sync/services/syncEngine.ts) · [tests](../../src/features/offline-sync/services/syncEngine.test.ts)
