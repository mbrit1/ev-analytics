# ADR 013: Protect Pending Changes During Sign-Out

## Status

Accepted architectural direction, amended 2026-12-23. Shared guard implemented.

[Issue #373](https://github.com/mbrit1/ev-analytics/issues/373) tracks delivery.
The [architecture guide](../architecture/authentication.md#sign-out-isolation) describes the
currently implemented behavior.

## Date

2026-12-16, amended 2026-12-23

## Context

EV Analytics is a private, single-owner application designed to support
charging data entry without connectivity.

A charging receipt saved offline may exist only in the local database until
synchronization succeeds. The same applies to newly created providers,
tariff changes, corrections and deletions.

The current sign-out flow clears the local domain records, synchronization
queue and reconciliation evidence. Signing out while changes are pending
can therefore permanently erase work that has never reached Supabase.

For example, the owner records a charging session at a location without
reception. Before reconnecting, the owner signs out. Clearing the local
database would remove both the receipt and its pending upload.

Preventing this accidental loss is the primary objective of this decision.

## Decision

Introduce a shared guard for explicit sign-out. Permit the existing sign-out
flow only when the application can establish that the current signed-in
identity remains unchanged and the complete local synchronization queue
is empty.

Retain the existing Dexie database, physical stores, synchronization
architecture and Supabase sign-out scope.

### Sign-out eligibility

Both mobile and desktop sign-out controls must use the same guard.

| Observed state | Required behavior |
|---|---|
| Verified identity and empty outbox | Proceed with the existing sign-out flow. |
| Pending local changes | Block sign-out and preserve the changes. |
| Failed or blocked uploads | Block sign-out and offer appropriate recovery guidance. |
| Queue check in progress | Wait for the result before proceeding. |
| Unreadable queue or uncertain identity | Block sign-out and explain that the application cannot safely complete the check. |

An empty queue establishes that no local mutations are currently waiting in
the outbox. It does not establish that all historical data can be restored
on a fresh device.

### Checking pending work

The guard must read the complete `sync_outbox` directly from Dexie.

Include all supported mutation types and tables, regardless of synchronization
status, including:

- Changes awaiting their first upload.
- Delayed retries and dependent mutations.
- Failed uploads and terminal conflicts.
- Pending corrections and deletions.

Any queued entry prevents sign-out. Entries belonging to an unexpected or
uncertain identity must also block the operation without exposing their
contents.

Do not authorize sign-out using a cached count, the visible synchronization
indicator or a filtered view of the queue. An unresolved or failed read must
never be treated as an empty result.

### Execution

Auth owns the shared sign-out operation.

1. Accept one sign-out attempt at a time within the current application instance.
2. Establish the initiating signed-in identity and check the complete local outbox.
3. If the check finds pending work or cannot establish eligibility, stop before
   invoking sign-out, disposing the synchronization runtime or clearing local data.
4. Immediately before entering the existing sign-out flow, recheck the identity
   and outbox. Stop if eligibility has changed.
5. Proceed once through the existing sign-out flow and preserve its error
   handling and cleanup order.

Production continues to invoke Supabase sign-out before disposing the
synchronization runtime and clearing local data.

Development mock mode retains its existing cleanup order. The guard must run
before either path can perform destructive work.

Session expiry alone never authorizes local deletion.

### User experience

When changes are pending, explain that signing out could erase changes that
have not yet been uploaded.

**Keep working** is the default action. Ordinary offline data entry remains
available while the owner is authorized.

Offer a separate synchronization retry when appropriate. For a known provider
conflict, direct the owner to the existing reconciliation flow.

When the application cannot check the queue, explain the uncertainty and
allow another attempt.

The application must:

- Preserve pending changes when sign-out is blocked or cancelled.
- Provide visible and accessible feedback at the point of interaction.
- Avoid exposing raw database errors, credentials or another identity's data.
- Require a new explicit sign-out attempt after synchronization or recovery.

A tariff save that is still running is not in the queue yet. Sign-out waits for
it before the first check, and stops if the save needs the driver. See
[sign-out during a tariff save](./011-tariffs-navigation-and-overlays.md#sign-out-during-a-tariff-save-2026-12-31).

There is no option to discard pending changes during sign-out. Successful
synchronization must never automatically initiate sign-out.

### Relationship to existing decisions

The following decisions remain in force:

- [ADR 002](./002-dexie-offline-first.md) — Dexie and offline-first persistence.
- [ADR 004](./004-supabase-auth-and-rls.md) — Authentication and remote data protection.
- [ADR 005](./005-outbox-sync-strategy.md) — Atomic local writes, synchronization,
  ordering, acknowledgements and runtime disposal.
- [ADR 006](./006-tariff-snapshots.md) — Historical pricing snapshots.
- [ADR 010](./010-provider-conflict-reconciliation.md) — Provider-conflict
  reconciliation, compatibility boundaries and durable recovery evidence.
- [ADR 012](./012-provider-plan-selection-reconstruction.md) — Provider-plan
  selection history restoration.

This amendment withdraws the previously proposed partial supersession of
ADRs 005 and 010.

No database migration, new synchronization lock, lifecycle record or remote
authentication protocol is required by this decision.

## Alternatives considered

### Retain the existing sign-out behavior

The existing behavior requires no additional implementation or maintenance.
It leaves the owner exposed to accidental loss of pending offline changes.

Rejected because a local queue check can address this risk with limited
architectural impact.

### Warn and allow explicit discard

A confirmation dialog could explain the risk and allow the owner to continue
signing out.

This introduces a destructive decision whose validity can change while the
dialog is open. It also permits permanent loss of the only available copy of
a charging receipt.

Rejected for the current scope.

### Coordinate all writers and implement recoverable sign-out

The [original decision of 2026-12-16](https://github.com/mbrit1/ev-analytics/blob/28c3b54634c5cbf9e04c004b4dc48bd3a476f606/docs/adr/013-local-data-ownership-and-safe-sign-out.md)
proposed protected physical stores, a durable ownership lifecycle,
transaction-level writer admission, cross-tab coordination and recoverable
remote logout.

This approach provides stronger intended guarantees. It requires a database
migration, changes across local writers and synchronization paths, and recovery
procedures for interrupted operations and historical application versions.

The investigation demonstrated that guarded legacy stores are a feasible
candidate for isolating historical writers. It also identified a usability
failure in historical application builds, where unsuccessful saves could be
difficult to notice.

The additional complexity and migration risks are disproportionate to the
current objective for a single-owner application. The broader design is deferred.

## Consequences

### Benefits

- Reduces the risk of accidentally erasing pending offline changes.
- Preserves the existing database schema and application compatibility.
- Retains normal offline data entry and synchronization behavior.
- Avoids introducing additional persistent lifecycle state.
- Keeps the change localized to explicit sign-out and its user-facing feedback.

### Accepted limitations

**Concurrent writes.** Another tab, an older application instance or an
outstanding operation can commit a change after the final queue check and
before cleanup completes. Such a change can still be lost. The guard does
not provide exclusive access across application instances.

**Blocked synchronization.** An unresolved upload failure can prevent sign-out
until the underlying problem is resolved. No destructive override is provided.

**Remote sign-out and interrupted cleanup.** Existing limitations concerning
lost responses, interrupted cleanup, authentication changes and account
transitions remain. This decision introduces no durable remote acknowledgement
or restart recovery protocol.

**Historical clients.** Previously cached application versions retain their
existing behavior until updated.

**Recovery completeness.** An empty outbox cannot establish that every local
record can be reconstructed from remote data.

The frequency of these scenarios is unknown. Reconsider the broader
architecture if observed incidents, additional users, shared-device
requirements or stronger recovery requirements justify it.

## Decision history

### 2026-12-16 — Original architecture

Accepted an architecture for protected local stores and coordinated,
recoverable sign-out. Required independent technical proofs for legacy-client
isolation and remote logout acknowledgement before implementation.

Recorded through [PR #374](https://github.com/mbrit1/ev-analytics/pull/374).

### 2026-12-23 — Reduced scope

Selected a conservative sign-out guard following a review of the application's
single-owner usage, implementation complexity and migration risks.

The original technical investigations remain incomplete.

| Investigation | Outcome |
|---|---|
| Legacy writer isolation | Guarded stores rejected the historical writes exercised in disposable experiments. |
| Atomic migration | The measured interruption and transaction-abort scenarios preserved the tested synthetic ledger. |
| Cached application and rollback | The tested historical applications could reopen after migration. Their rejected saves did not provide sufficiently visible feedback. |
| Complete legacy isolation and concurrency proof | Incomplete and deferred. |
| Remote logout acknowledgement and recovery proof | Pending and deferred. |

These observations do not establish production readiness for the original
architecture. Its [technical proof requirements](https://github.com/mbrit1/ev-analytics/blob/28c3b54634c5cbf9e04c004b4dc48bd3a476f606/docs/adr/013-local-data-ownership-and-safe-sign-out.md#required-technical-proofs)
remain applicable if that architecture is revived.

The reduced sign-out guard has its own acceptance criteria in
[issue #373](https://github.com/mbrit1/ev-analytics/issues/373).

See [blocked sign-out recovery](../infrastructure-runbook.md#blocked-sign-out) for operational guidance.
