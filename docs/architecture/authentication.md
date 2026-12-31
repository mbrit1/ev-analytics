# Authentication and local ownership

[Architecture overview](../architecture.md)

## Session and owner

In production, `AuthProvider` reads the initial Supabase session and
subscribes to auth changes. A newer event takes precedence over a late
initial lookup. Components read the resulting context through `useAuth`.
[App](../../src/app/App.tsx) gates the domain screens and binds the sync
runtime to the user ID. Replacing the token for the same owner keeps that
runtime alive. An owner change invalidates [session drafts](sessions.md#sessions-presentation-and-continuity)
and [tariff navigation](navigation.md).

[ADR 004](../adr/004-supabase-auth-and-rls.md) covers private access.
[Row ownership](data-model.md#relationships) applies to remote relationships
as well as individual rows.

## Sign-out isolation

An explicit sign-out checks for unsent work before it can clear this device.
The diagram follows the production path.

```mermaid
flowchart TD
  Wait[Wait for running tariff saves] -->|Saved| Check{Both checks pass?}
  Wait -->|Driver must act| Stop[Drop the attempt and say why]
  Check -->|Pending or uncertain| Block[Stop and keep local data]
  Check -->|Yes| SDK{Signed out in time?}
  SDK -->|No| Keep[Skip local cleanup]
  SDK -->|Yes| Drain[Drain sync runtime]
  Drain --> Clear{Cleanup succeeds?}
  Clear -->|Yes| Done[Local data cleared]
  Clear -->|No| Warn[Report cleanup failure]
```

Both header controls call [Auth](../../src/features/auth/hooks/useAuth.tsx).
`AuthProvider` admits one explicit attempt at a time in this app instance.
The [guard](../../src/features/auth/services/signOutGuard.ts) checks the current session and reads
the entire Dexie outbox directly, repeating both checks immediately before
execution. Any entry blocks sign-out, including delayed uploads, dependent
writes, deletions and terminal failures. Unreadable state, unexpected ownership
or an identity change stops the attempt without disclosing details.

[Sign-out feedback](../../src/app/useSignOutFlow.ts) supports cancellation until
execution begins. Check again only reads state. Retry sync requests an ordinary
runtime pass after rechecking eligibility. Provider review requires a typed
conflict and both current identifiers. Recovery never resumes sign-out.

A running tariff save is not in the outbox yet, so an attempt waits for it
before the first check. If the save fails or needs the switch confirmation, the
attempt is dropped and the form or the confirmation says so. A failure no longer
stops the attempt once the driver has left the form. See
[ADR 011](../adr/011-tariffs-navigation-and-overlays.md#sign-out-during-a-tariff-save-2026-12-31).

If an attempt fails while its owner is still signed in, the dialog stays open.
**Try again** starts a new attempt with every check. Nothing retries by itself.
A failure after the session ended is reported on the login screen instead.

### Execution and cleanup

Production calls Supabase sign-out with the existing default scope, then drains
the runtime and calls [clearLocalUserData](../../src/infra/db/db.ts) on success.
An SDK request that takes longer than ten seconds counts as failed, so the owner
can keep working. A late success may still end the session, but cannot clear
local data from that attempt. A cleanup failure
after SDK sign-out is reported on the login screen and stays visible after
signing in until the next sign-out attempt.
Development mocks drain and clear before SDK sign-out. Local cleanup clears
all four domain tables, the outbox and reconciliation records in one transaction.
Session expiry alone never authorizes cleanup.

### Limits

As described in [ADR 013](../adr/013-local-data-ownership-and-safe-sign-out.md),
a write committed after the final check can still race cleanup. An empty queue
does not guarantee a complete restore. Lost SDK replies and interrupted cleanup
remain unresolved. See [recovery guidance](../infrastructure-runbook.md#blocked-sign-out).

## Code and tests

- [Session lifecycle](../../src/features/auth/hooks/useAuth.tsx) · [tests](../../src/features/auth/hooks/useAuth.test.tsx)
- [Sign-out checks](../../src/features/auth/services/signOutGuard.ts) · [tests](../../src/features/auth/hooks/signOutGuard.test.tsx)
- [Sign-out feedback](../../src/app/useSignOutFlow.ts) · [tests during a tariff save](../../src/app/App.signOutTariffSave.test.tsx)
