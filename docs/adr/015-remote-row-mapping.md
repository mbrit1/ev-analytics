# ADR 015: Share remote row mapping within offline sync

## Status

Accepted on 2026-12-28 and amended on 2026-12-31 and 2027-01-02. All four tables use shared
column lists, decoders, batch validation and upload mappings. Recovery detects
stale reviews using the original selected fields.

The amendment is accepted. Its three changes are delivered separately, in order.

1. Implemented in #489. Share field definitions with recovery comparisons, preserving behaviour.
2. Implemented in #490. Omit null deletion markers on ordinary writes and block malformed deletes.
3. Implemented in #491. Reject remote timestamps that include a time without a timezone.

The 2027-01-02 amendment (#527) infers the domestic or roaming choice of a
downloaded plan session instead of leaving it undefined. The choice is still
not uploaded. A synced column would be exact for new sessions, but it needs a
migration, and older sessions would still need the inference. When a tariff
charges the same for both, a downloaded session cannot show which one applied.

## Context

Before the shared decoders, hydration converted a null deletion marker to
`undefined` while provider conflict recovery could retain `null`. Both now
decode it consistently. An existing queued payload can bypass decoding, and
an upsert that sends `deleted_at: null` can revive a row deleted on another
device. Conversely, omitting the marker on a delete can leave the row active
even after a successful upsert.

Recovery previously listed comparison fields separately. A new column could be
uploaded and then silently ignored when recovery checks for conflicting
changes. A timestamp without a timezone can also lead two devices to
interpret the same remote value as different instants.

## Decision

One pure, internal offline-sync module owns remote table names, column lists
and both mapping directions for providers, tariff versions, tariff selections
and charging sessions. This includes mapping local `sessions` to remote
`charging_sessions`. Use directional names such as `decodeChargingPlan` and
`encodeChargingPlan`. Callers own queries, authentication, ownership policy,
transactions, error handling and the decision about whether rows are compatible.

Give each entity one typed field definition. Derive selected columns and
recovery comparison fields from it. Require a type-checking error when a new
field in the declared row types lacks a decision for decoding, uploading or
comparison. Make exclusions explicit, including local-only `pricing_context`
and generated `valid_period`. Keep each encoder and decoder explicit.

Each decoder returns a domain row or a malformed result. Internal diagnostics
identify the entity, field when applicable and failure category. Exclude field
values, raw rows and database error details. Keep existing user-facing failure
categories.

### Reading rows

- Project known domain fields. Discard unexpected and generated columns such
  as `valid_period`. Derive `pricing_context` as `ad_hoc` for ad-hoc sessions.
  For plan sessions, infer it from the recorded prices. Compare the applied
  price per kWh with the stored domestic and roaming prices of the session's
  charging type. If exactly one matches, that is the choice. If both or neither
  match, or the applied price is missing, leave it undefined, which the app
  handles as domestic. A missing price never matches, while zero is a real
  price. Decode only the exact affiliation
  wrapper defined in [ADR 014](014-affiliation-wire-format.md). Preserve other
  affiliation objects and the contents of nested pricing data.
- Decode valid strings and `Date` values to `Date` objects. Interpret a valid
  `YYYY-MM-DD` as midnight UTC for every date field, including session
  timestamps. Any string with a time must include `Z` or a numeric offset
  (`±HH`, `±HHMM` or `±HH:MM`).
  Apply this rule to both ISO and space-separated timestamps. Reject invalid
  calendar dates and times, including times without a zone.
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
Even one malformed or foreign row alongside a valid provider match blocks
confirmation. Recovery requires one active provider matching the normalized
name, reads its tariff versions and checks only affected tariff selection and
plan-mode session IDs. A missing remote selection or session requires an
exact, durable outbox payload for that local row. Confirmation rebuilds
queued payloads from the rebound local rows. Replay performs the uploads.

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

For all four tables, preserve valid deletion dates. On `INSERT` and `UPDATE`,
omit `deleted_at` from the serialized upload when it is missing, undefined or
null, including in previously queued payloads. Also omit an invalid value,
such as an invalid `Date` or a time without a zone, and let the rest of the
edit upload. The app queues deletions as `DELETE`, so a bad marker on an
ordinary write does not signal a deletion. Keep the original queued payload for
exact acknowledgement checks.

Replay must check a `DELETE` before upload. If `deleted_at` is missing,
undefined, null or invalid, retain the operation as a non-retryable
validation failure. Never infer a timestamp, send the upsert or acknowledge
the delete in this case. Apply the existing terminal failure ordering in
ADR 005. Later writes cannot pass this failure until it is resolved.

Omit an undefined end date or session price snapshot. Send explicit null end
dates. Wrap affiliation text per ADR 014. Send cleared tariff prices,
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

Verify that adding an unclassified field fails type checking. Exercise
changes to compared fields and confirm that local-only and generated values
stay excluded. Test the same remote dates under different device timezones,
including date-only values, explicit offsets and missing zones. Through
replay, verify that an ordinary write cannot clear a remote deletion marker
and that a malformed delete stays queued without a remote call, a false
acknowledgement or a later write passing it.
