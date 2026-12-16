# ADR 013: Local Data Ownership and Safe Sign-Out

## Status

Accepted architectural direction. Implementation and both technical proofs
are pending. [Issue #373](https://github.com/mbrit1/ev-analytics/issues/373)
tracks delivery. The [architecture guide](../architecture.md#sign-out-isolation)
describes the behavior currently shipped.

## Date

2026-12-16

## Context

An offline receipt and its queued upload can be the only copies of a change.
Today, [sign-out](../../src/features/auth/hooks/useAuth.tsx) acts on the
Supabase result, drains this tab's sync runtime and
[clears six stores](../../src/infra/db/db.ts) in one transaction. Another tab
can save after confirmation. An auth callback can expose the next sign-in
before that transaction finishes. A crash can also leave the previous ledger
behind after the server accepted logout.

A single owner can encounter all three failures. A warning cannot establish
what will be erased, and a queue badge cannot establish ownership or consent.

## Decision

Keep one Dexie database per browser storage profile. Move the four domain
stores (providers, charging plans, provider-plan selections and sessions),
the outbox and provider reconciliation evidence to physical names outside
the reach of known legacy clients. Keep one durable lifecycle record in that
database. This lets the app commit ledger changes and their authorization
checks together, and later commit erasure and its completion together.

Auth owns one sign-out operation for both controls. It coordinates runtime
quiescence through the public offline-sync interface. Database infrastructure
enforces the transaction rules. A new build must never silently resume using
the old stores. Repair forward after cutover, even if the UI is rolled back.

### Partial supersession

- [ADR 005, Authenticated sync runtime](./005-outbox-sync-strategy.md#authenticated-sync-runtime).
  Replace automatic startup on authentication alone. Startup, retries,
  reconnects and queued reruns also require lifecycle admission for the
  current owner and generation. Preserve atomic offline saves, exact
  acknowledgements, ordering, the sync lock and the disposal barrier.
- [ADR 010, Decision](./010-provider-conflict-reconciliation.md#decision).
  Replace the v6 compatibility assumption for access to the protected ledger.
  Require participation in the lifecycle protocol and demonstrated exclusion
  of older writers. Resuming sync after exclusive recovery is conditional on
  renewed admission. Preserve explicit confirmation, graph validation,
  atomic reconciliation, durable evidence and forward-only repair.

Both records otherwise remain in force. [Dexie](./002-dexie-offline-first.md),
[Supabase Auth and RLS](./004-supabase-auth-and-rls.md) and
[historical pricing](./006-tariff-snapshots.md) remain unchanged.
[Selection history restoration](./012-provider-plan-selection-reconstruction.md)
is separate. An empty queue does not prove a complete fresh-device restore.

## Lifecycle invariants

| State | Allowed behavior |
| --- | --- |
| Active | Only the admitted owner and generation can use the ledger. Ordinary saves work offline. |
| Reviewing changes | Work can continue. A changed revision invalidates the review. Cancellation leaves all work intact. |
| Sign-out pending | The durable record closes access before the remote request. No normal reads, writes, sync, recovery or account switch can start. |
| Outcome unknown | Keep all data isolated. Allow only recovery that verifies the original owner. Never infer success from elapsed time or missing credentials. |
| Cleanup pending | Acknowledgement is durable. Only the matching operation may retry local cleanup. |
| Clean | The ledger is empty and the old generation has retired. Fresh authentication may establish a new owner. |

1. **Admit before use.** Check the durable record before mounting private
   views, live queries, editors or the runtime, including on reload and tab
   restoration. Session hydration and auth events supply identity evidence.
   They cannot grant access, authorize erasure or revive stale work. Hide
   private state on identity loss and reset transient views on owner change.
   Expiry alone never triggers cleanup. Missing or inconsistent ownership
   evidence with existing data blocks admission and deletion.
2. **Check every writer at commit.** In the same transaction as the mutation,
   check the captured owner, generation and phase. Advance a monotonic work
   revision with every change to reviewed work, including in-place replacements,
   retries, acknowledgements, supersession and reconciliation. Cover nested
   saves, hydration and direct table writes. Reject stale work atomically
   and report an unsuccessful save. Check admission before remote dispatch
   and again when applying its result.
3. **Bind the decision to exact work.** Read the entire profile queue,
   including never-attempted, delayed, dependent and terminal entries. Check
   ownership across all six stores. Block on unreadable, malformed, mixed
   or unresolved evidence. One-step sign-out requires verified emptiness.
   Otherwise default to **Keep working**. If discard is approved, bind the
   decision to the owner, session, generation, scope, revision and canonical
   set of entries including IDs, actions, tables, timestamps, payloads and
   retry state. A correction replacing an acknowledged item invalidates
   consent even if the count stays at two. Persist only the minimum operation
   metadata and fingerprint. Keep tokens and receipt contents out of the
   lifecycle record, messages and logs.

### Execution and restart

1. Collect the decision without holding an exclusive lock or transaction.
   Serialize submissions. Stop new local starts and await runtime disposal
   before requesting exclusive profile access, then the existing
   [database sync lock](../../src/features/offline-sync/services/syncExclusion.ts).
   Other participating tabs must relinquish private access first. Block if a
   tab cannot safely release it, a lock is unavailable or legacy exclusion
   is uncertain. Never await a runtime queued behind a lock held by sign-out.
2. Reverify the intended identity. In a short transaction, reread the
   authoritative state and compare the decision. On mismatch, stop before
   logout and require fresh review. Otherwise persist the operation ID,
   decision and closed phase together. Maintain exclusion through cleanup
   or a durable recovery state. Never hold a database transaction across a
   dialog or network request. Auth callbacks must return without waiting on
   the coordinator.
3. Dispatch once for the verified session and scope. The SDK can remove the
   current credentials after the response, even on an error. Serialize auth
   storage changes across tabs through SDK completion or make credential
   removal conditional on the intended session. Block before dispatch if
   neither guarantee is available. Never remove a replacement session.
4. On definite failure, preserve the ledger. Reopen only after verifying
   that the same owner is authorized and the attempt cannot still complete.
   A lost reply or restart with only a pending intent means **outcome unknown**,
   even if local auth disappeared. Require isolated same-owner reauthentication
   and a fresh decision before a new attempt. Reauthentication cannot prove
   the earlier outcome. Ignore stale completions.
5. Persist a matching remote acknowledgement as **cleanup pending** even if
   SDK credential removal or a callback fails. If the acknowledgement cannot
   be recorded, keep the ledger closed and intact. After restart, a durable
   acknowledgement permits local recovery only. Verify termination of the
   intended local session independently. An empty auth slot alone proves
   neither which session was removed nor remote success.
6. Recheck the operation, ownership, revision and approved work under exclusion.
   A mismatch keeps the ledger isolated. Clear all six stores and commit
   **clean** with a new generation in one transaction. On abort, retain the
   previous data and marker. Offer a bounded, idempotent local retry without
   another remote logout. Release locks in reverse order on every exit.
   A later owner waits for committed cleanup.

## Required technical proofs

Both proofs must pass independently on disposable data before production
migration or sign-out changes. Record the versions, scenarios, observations
and remaining gaps. An unobserved case stays pending. A failed invariant
blocks destructive delivery.

### A. Legacy isolation and atomic migration

- Exercise historical builds covering distinct shipped schema and writer
  behaviors, including a client without the sync lock. Justify any equivalent
  cases. Cover an open connection, a blocked upgrade, a suspended tab, a cold
  reopen, a cached PWA and Dexie's schema repair. Merely receiving
  `versionchange` does not establish exclusion.
- Race a delayed legacy transaction against a blocked upgrade and final
  cutover. Every reported successful save must appear exactly once in the
  protected ledger. A losing save must fail visibly without residue.
- Compare a known ledger before and after cutover. Preserve IDs, pricing
  snapshots, cents, UTC dates, missing values, tombstones, ordered outbox
  payloads, retry state, key allocation and reconciliation references.
  Interrupt migration at each boundary. Reopen to either the intact original
  or one complete protected ledger with a committed cutover marker. Demonstrate
  rollback on failure and no duplicate import on retry.
- Attempt legacy reads, saves, hydration, replay and logout after reopening.
  Require no access to protected rows, no successful stranded save, no second
  writable queue and no fallback import, even after a UI rollback. Check
  obsolete stores for residue.
  Empty legacy stores that reject historical writes are a candidate to prove.
- Race a second-tab edit, a pending upload and recovery against sign-out.
  Show that earlier commits invalidate consent and later writes fail without
  partial data. Account for shared auth callbacks, cached credentials and
  requests already in flight. Local isolation cannot retract an issued
  request. If safe cutover cannot be established, demonstrate that the
  operation stops without deletion.

### B. Remote logout acknowledgement and recovery

- Use the lockfile Supabase SDK (2.120.0 at decision time), isolated auth
  storage and injected transport. Observe the SDK's own request via
  `global.fetch`. Match one operation to the configured project, exact logout
  endpoint, POST method, requested scope and actual bearer token for the
  verified owner and session. Reject mismatches and duplicates before sending.
  Do not issue a second logout or use privileged credentials.
- Define and verify the accepted response contract. Only a matching,
  non-redirected endpoint acknowledgement permits recording remote success.
  SDK success alone, a missing request, 401/403/404 responses, a missing
  session or a sign-out callback are insufficient. Exercise local and global
  scope, refresh failure, token rotation and late or duplicate results.
  Acknowledgement does not invalidate already issued access tokens immediately.
- Attempt sign-in and refresh in another tab between dispatch and credential
  removal. Show that replacement credentials survive. Interrupt each auth
  storage removal, callback and acknowledgement write independently. Prove
  session-specific local recovery without repeating an acknowledged logout.
- Simulate loss before and after server acceptance with identical client
  errors. Restart before dispatch, after dispatch, before recording success,
  during each store clear and after commit. Verify retained evidence on
  uncertainty, complete rollback on failed cleanup and exactly one committed
  purge on retry. During every interruption a second identity must see no
  previous data, counts, errors or drafts and cannot hydrate, replay or erase.

## Alternatives considered

A controlled upgrade with cooperative locks alone leaves old tabs able to
reopen the original stores. Separate owner databases add a recovery protocol
across databases for migration, cleanup and profile admission. This app has
no requirement to retain several owners' ledgers.

## Consequences

The design adds a local migration and can delay sign-out while another tab
or an unresolved operation holds private data. Preserve normal offline entry
for an authorized owner. Keep destructive actions unavailable until safe.

The owner still needs to decide whether to offer explicit discard and whether
logout covers the current session or all sessions. Combined sync and sign-out
is deferred. Any future combined action requires evidence for each reviewed
mutation and a final exclusive empty-queue check. Update the architecture
guide and recovery runbook when the behavior ships.
