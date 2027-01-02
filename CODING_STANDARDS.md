# Engineering judgement in EV Analytics

Use these questions where the change affects the behavior described. The
[contribution guide](CONTRIBUTING.md#architecture-and-domain-rules) owns
conventions and checks. The [architecture map](docs/architecture.md#where-to-start)
points to the domain decisions and tests for each workflow.

## Boundaries and dependencies

Follow runtime imports through public feature entry points. A pure calculation
or decoder should work without initializing storage, authentication or UI.
Distinguish a dependency visible in source from a measured change in bundle
size or startup behavior. Explain the cost of a new abstraction in terms of
the callers and rules it brings together.

## Shared contracts

Callers reading the same record should agree on its meaning. Identify which
differences belong to caller policy. For example, download can skip a foreign
provider after checking its owner, while recovery must block the operation.
Both need the same definition of a valid provider. See
[ADR 015](docs/adr/015-remote-row-mapping.md).

Define accepted inputs before relying on a permissive parser. Check whether
normalization can hide invalid input or erase evidence needed later. Preserve
meaningful distinctions such as zero versus unavailable, an omitted field
versus an explicit clear, and historical versus current prices. See
[pricing snapshots](docs/adr/006-tariff-snapshots.md).

## Failure and recovery

Judge a failure by what the driver can do next and what state survives.
Trace a retry through partial success, cancellation and ownership changes.
Check whether the operation can safely resume without losing offline edits,
duplicating writes or using a stale review. After any wait, confirm that the
session that asked is still current. The same account can sign out and in within
one React update, so a matching user ID is not proof. See the
[session change tests](src/app/App.sessionOwnerChange.test.tsx).

Records can change or disappear while a form or dialog is open. Check that it
still saves what it shows, and that it does not replace the driver's choice
unnoticed.

Follow errors through the service and its consumers. Internal diagnostics
should explain the failure without exposing private values. Consult the [outbox](docs/adr/005-outbox-sync-strategy.md),
[conflict recovery](docs/adr/010-provider-conflict-reconciliation.md) and
[sign-out](docs/adr/013-local-data-ownership-and-safe-sign-out.md) decisions.

## Evidence

Prefer assertions about observable outcomes that would fail if the guarantee
were removed. For a rejected operation, check both the reported result and
the state that must remain intact. Distinguish evidence from isolated tests,
integration tests, browser checks and live systems. Document any assumption
that changes the verdict.
