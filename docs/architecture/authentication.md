# Authentication and local ownership

[Architecture overview](../architecture.md)

## Sign-out isolation

Both header controls call [Auth](../../src/features/auth/hooks/useAuth.tsx).
The [guard](../../src/features/auth/services/signOutGuard.ts) admits one explicit
attempt at a time in this app instance. It checks the current session and reads
the entire Dexie outbox directly, repeating both checks immediately before
execution. Any entry blocks sign-out, including delayed uploads, dependent
writes, deletions and terminal failures. Unreadable state, unexpected ownership
or an identity change stops the attempt without disclosing details. A token
refresh for the same owner leaves the sync runtime running.

[Sign-out feedback](../../src/app/useSignOutFlow.ts) supports cancellation until
execution begins. Check again only reads state. Retry sync requests an ordinary
runtime pass after rechecking eligibility. Provider review requires a typed
conflict and both current identifiers. Recovery never resumes sign-out.

Production calls Supabase sign-out with the existing default scope, then drains
the runtime and calls [clearLocalUserData](../../src/infra/db/db.ts) on success.
An SDK request that takes longer than ten seconds counts as failed, so the owner
can keep working. Its late success never clears local data. A cleanup failure
after SDK sign-out is reported on the login screen and stays visible after
signing in until the next sign-out attempt.
Development mocks drain and clear before SDK sign-out. Local cleanup clears
all four domain tables, the outbox and reconciliation records in one transaction.
Session expiry alone never authorizes cleanup.

As described in [ADR 013](../adr/013-local-data-ownership-and-safe-sign-out.md),
a write committed after the final check can still race cleanup. An empty queue
does not guarantee a complete restore. Lost SDK replies and interrupted cleanup
remain unresolved. See [recovery guidance](../infrastructure-runbook.md#blocked-sign-out).
