# ADR 015: Share remote row mapping within offline sync

## Status

Accepted on 2026-12-28. Table names, column lists and upload mappings are shared,
and recovery detects stale reviews as described below. Providers, tariff versions and
tariff selections use shared decoding and batch validation. Shared session
decoding is pending.

## Context

Initial hydration and provider conflict recovery interpret the same remote
columns differently. For example, hydration turns a null deletion marker into
`undefined`, while recovery can retain `null`. That distinction matters on
upload. An upsert that sends `deleted_at: null` can revive a row deleted on
another device.

## Decision

One pure, internal offline-sync module owns remote table names, column lists
and both mapping directions for providers, tariff versions, tariff selections
and charging sessions. This includes mapping local `sessions` to remote
`charging_sessions`. Use directional names such as `decodeChargingPlan` and
`encodeChargingPlan`. Callers own queries, authentication, ownership policy,
transactions, error handling and recovery comparisons.

Each decoder returns a domain row or a malformed result. Internal diagnostics
identify the entity, field when applicable and failure category. Exclude field
values, raw rows and database error details. Keep existing user-facing failure
categories.

### Reading rows

- Project known domain fields. Discard unexpected and generated columns such
  as `valid_period`. Derive `pricing_context` as `ad_hoc` for ad-hoc sessions
  and leave it undefined for plan sessions. Decode only the exact affiliation
  wrapper defined in [ADR 014](014-affiliation-wire-format.md). Preserve other
  affiliation objects and the contents of nested pricing data.
- Convert valid date strings and Date values to Dates. Reject invalid dates.
  Map missing and null `deleted_at` to `undefined`. Map missing and null
  `valid_to` to `null` for both tariff versions and selections.
- For other optional top-level fields, convert null to `undefined` where the
  domain type excludes null. Preserve permitted and required nulls, including
  ad-hoc session links. Missing measurements stay unavailable. Zero stays zero.
- Combine the existing structural checks for identifiers, names, required
  numbers, session modes and references. For example, reject a plan session
  with ad-hoc pricing, blank or padded IDs, non-finite required amounts or
  a non-string tariff name snapshot when present. Keep the existing ad-hoc
  pricing and selection snapshot checks. A session snapshot can be an empty
  object, so applying the selection validator to it would reject existing
  receipts. Defer broader validation of historical optional fields.

### Applying rows

An empty array is a valid response. A null or non-array result from a
successful query, a missing or invalid owner, or a repeated ID within a
table response makes the batch malformed. This includes identical duplicates.
Distinct active providers matching the same name remain a separate ambiguity.

Hydration fails only the affected table. Check owner identity before
skipping foreign providers and tariff versions, then fully decode owned rows.
Validate the whole session response before filtering by owner. Keep the
pending-write and local ownership protections in
[ADR 005](005-outbox-sync-strategy.md). Initial hydration still excludes
tariff selections.

Under [ADR 010](010-provider-conflict-reconciliation.md), both preparation
and confirmation must block on any malformed row in a recovery batch or a
change of authenticated owner. Transport failures are retryable. Recovery
retains responsibility for matching the provider, checking the graph, proving
outbox coverage, detecting stale reviews and recording the atomic rewrite.
Even one malformed row alongside a valid provider match blocks confirmation.

### Detecting a stale review

Use decoded rows for graph compatibility. For the review token, retain the
original values and key presence of the selected remote fields before
normalization. Exclude unselected fields. Compare the same evidence during
preparation and confirmation. A changed timestamp string, including a change
below millisecond precision, or a switch from missing to null must invalidate
the review even when the decoded values agree. Keep the existing deterministic
serialization of local rows and outbox payloads and the completion evidence
required by ADR 010.

### Uploading rows

Keep the existing serialized payloads. Omit an undefined deletion marker,
end date or session price snapshot. Send actual deletion dates and explicit
null end dates. Wrap affiliation text per ADR 014. Send cleared tariff prices,
notes, affiliation and clearable session fields as null. Preserve the derived
set of clearable session fields, including measurements, applied prices and
optional links. Keep zero values and exclude local pricing context.

Recovery can treat missing and null values as equivalent for comparison.
Reusing those comparison records for uploads would turn omissions into
explicit clears.

## Verification contract

Use table-driven round trips for all four entities and both session modes.
Check domain equivalence after encoding and decoding, allowing for the
normalizations above and local-only context. In the reverse direction, check
the writable representation. Assert serialized key presence separately for
omitted fields, explicit nulls, zero values and deletion dates. Include
wrapped text, other affiliation objects, snapshots and generated columns.

Exercise malformed batches through both callers. Verify table isolation,
owner filtering and pending-write protection during hydration. Verify
blocked versus retryable outcomes, stale reviews, preserved snapshots and
atomic rollback during recovery.
