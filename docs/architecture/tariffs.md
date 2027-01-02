# Tariffs and providers

[Architecture overview](../architecture.md)

A provider can offer several named tariffs. Each price period is a version
of its tariff. When a new provider name matches an existing active provider
after normalization, the save stops. The driver can select that provider
instead and keep the entered tariff values. For conflicts detected during
upload, see [provider recovery](offline-sync.md#provider-conflict-recovery).

## Validity and base fees

For example, a price change on 1 March followed by retirement at the end of
30 April produces these UTC dates. The UI shows 30 April as the last active day.

```text
  1 Jan                 1 Mar                 1 May
  |---- version A ------|---- version B ------|  retired
  |       €0,49/kWh     |        €0,55/kWh    |
    28 Feb uses A       1 Mar uses B          1 May has no price
```

Charging-plan validity is `[valid_from, valid_to)`; a null `valid_to` is open
ended. Non-deleted plans with `monthly_base_fee > 0` have a provider-level
one-paid-tariff invariant, while zero-fee definitions may overlap. The local
tariff timeline module validates the invariant within its mutation transaction,
and the remote exclusion constraint validates it again on replay.

A tariff groups non-deleted plan versions by provider ID and normalized
tariff name. Its lifecycle is derived from the half-open UTC timeline rather
than stored: it is current when a version applies on the UTC day, scheduled
when only a future version exists, ending today when its final current version
closes at the next UTC boundary, and retired when neither current nor future
versions exist. The UI presents the stored exclusive `valid_to` as the
inclusive last day.

A version with equal start and exclusive end dates covers no days. Keep those rows in the
opened snapshot and include them in whole-tariff renames and deletion.
The list, editor and local changes use only actual price periods for
availability, upcoming prices, gaps and overlaps. An empty row still
reserves its start date under the stored name. The database ignores case
but preserves surrounding spaces in legacy names. Before queuing any
writes, check all remaining rows for duplicate starts, including when
a promotion restores prices or a switch adds a replacement. A refused
save scrolls the form to the error unless the stopped sign-out note
already handles scrolling.
If every row is empty, the retired entry has no last day and creating a
new tariff from it copies only the provider and name.

## Paid tariff switch

Adding a paid tariff, including one created from retired history, can shorten
one earlier paid version of a different tariff. The
[switch rule](../../src/features/charging-plans/model/paidTariffSwitch.ts) checks
the candidate against all non-deleted prices for that owner and provider on
the UTC day of each transaction. The rendered list supplies no eligibility
or history. Matching names ignore case and surrounding whitespace.

```mermaid
flowchart TD
    A[Add in Dexie] --> B[Check candidate, unused ID and same-name timeline]
    B --> C{Evaluate paid overlaps}
    C -->|None| D[Save normally]
    C -->|Retired or ineligible| E[Abort and explain in the form]
    C -->|One eligible version| F[Abort and offer the switch]
    F -->|Cancel| G[Return to the mounted form]
    F -->|Switch tariff| H[New transaction checks owner, provider, opened history and retirement]
    H --> I{Same rule on fresh prices and UTC day}
    I -->|Same eligible version| J[Validate both resulting timelines and fees]
    I -->|Otherwise| K[Abort and explain in the dialog]
    H -->|Refused| K
    J -->|Refused| K
    J -->|Valid| L[Commit UPDATE then INSERT with both queue entries]
```

Count overlapping paid versions individually. An ended version can qualify
if the tariff has current or upcoming prices, even free ones. If any paid
overlap belongs to a retired tariff, the form names the latest final active
day among those tariffs, including later free prices. Otherwise multiple
overlaps or a version starting on or after the proposed start prevent a
switch. A new paid tariff must cover at least one day, even without a
conflict. This restriction does not apply to a new tariff without a base fee.
If historical versions overlap, the latest end determines the last active day.

The offer keeps the submitted prices, the exact version ID and the whole
opened tariff snapshot. Even staged provider writes roll back. Confirmation
checks [the snapshot](#transaction-checks) before fresh conflicts. An identical
rewrite or provider rename is harmless. A positive fee changing to another
positive fee without a timestamp or date change is invisible to this snapshot.
A fee dropping to zero still changes eligibility. Midnight matters only if
the tariff has retired. A refusal keeps the dialog open. Cancel returns to
the mounted form, where Save obtains a fresh decision.

Only the confirmed version ends at the new start. Later prices stay in place,
and earlier prices never resume automatically after a finite replacement.
Both rows and their queue entries commit together offline. An error on
either write rolls back the transaction. Sessions, price snapshots and
provider selections stay unchanged.

## Price changes on the tariff card

Only a version starting after the current UTC day counts as upcoming. From its
effective date a version is current pricing. The tariff card dates price changes,
not versions: versions that follow each other directly with the same prices and
fees count as one run, so a change of notes or affiliation alone is not
announced. "Prices until" names the last day of a run that other prices follow
directly, "Ends" or "Ends today" the last day of a run that nothing follows
directly, and a run without an end has no date line. A tariff that has not
started shows "Starts", lists its first prices at any distance and, when its
first run ends, adds that run's last day on the same line. A tariff returning
after a gap shows only "Starts" and lists its prices from seven days before they
apply. From seven days before a price change, or before different prices resume
after a gap, one table compares all current and upcoming prices under "Until"
and "From" with their dates, which replaces the "Prices until" or "Ends" line.
A gap between the two is stated as "Not available" with its days, and a price
missing on either side reads as unavailable. The card does not infer promotions
from price matching. The tariff calendar day rolls over at UTC midnight, not local midnight, so in Central
Europe it changes at 01:00 or 02:00 local time. An open app re-reads the day on a
timer and again when it becomes visible, is restored, or regains focus. Session
pricing does not use this day: it resolves the version for the date entered on
the session.

## Editing versions

A start date can hold only one version of a tariff, so adding
prices on an occupied date is rejected. An existing future version is edited
in place by ID instead. That edit keeps the version's validity and is rejected when
the version has started. New prices must start after the current UTC day and after
the last version starts, and they store the submitted values as entered, so an
emptied note or affiliation stays empty. A name belongs to all versions of a
tariff. It can be changed from the current version or, when none applies, from
the first upcoming one; one transaction then renames and queues every version.
Otherwise an edit changes and queues only its own version. Prices that have ended
cannot be edited. Prices already
recorded on charging sessions do not change.

## Transaction checks

Every change the user makes to a tariff timeline goes through one function,
`changeTariff` in the
[tariff timeline module](../../src/features/charging-plans/services/tariffTimeline.ts).
The caller passes the kind of change, its values and, unless it adds a tariff, the
tariff as the user saw it. The
[change model](../../src/features/charging-plans/model/tariffChanges.ts) turns this
into the versions to write. The module checks the timeline they would result in,
inside the write transaction. Creating a tariff together with its provider is one
such change, so neither is saved without the other. Sync hydration and provider
conflict recovery write plan rows without these rules.

- **Changed since opened:** a change to an existing tariff carries the ID,
  `updated_at` and validity of every version the user saw. It is refused if any
  version was changed, added or removed since. A sync that rewrites identical
  rows does not count as a change.
- **Retired:** a tariff without current or upcoming prices is read-only. It can
  be added again or deleted.
- **Overlap:** a change is refused if a tariff it touches would still have
  overlapping versions, even if they overlapped before. Only that tariff is
  blocked, not the provider's other tariffs.
- **Gaps:** existing gaps may stay or shrink, but an edit must not create or
  widen one. Correcting an overlap may uncover a gap that the overlap was
  hiding. A paid-tariff switch may leave a gap, because it ends the incumbent on
  purpose. Removing upcoming prices may create or widen one when no earlier prices
  directly precede them.
- **Paid tariffs:** the provider-level rule from
  [ADR 009](../adr/009-provider-active-tariff-invariants.md) applies separately.

Of these rules, deleting a tariff applies only the first, so overlapping versions
can always be removed. Adding a tariff never overwrites a stored version. A refusal
is a `TariffChangeRefusedError` with a reason and a message for the user, and
writes neither versions nor queue entries.

An unchanged end date gets no exception: on overlapping versions, a price edit is
refused until the end date is corrected. The refusal names the end date that
fixes the overlap when the current version's end can fix it. For overlapping
upcoming versions it names the day from which they can be corrected; otherwise it
points at deleting the tariff. The form shows the end date as fixed text only
when the next version starts right after the current one, so an overlap can be
corrected there.

## Retirement

Retirement is an atomic local mutation of one tariff. The service
applies the [transaction checks](#transaction-checks) and requires that a version
applies on the UTC day the user confirmed. One Dexie transaction closes the
current version at the next UTC day boundary, soft-deletes later scheduled
versions, and queues every changed plan in `sync_outbox`; any failed write
rolls back the complete mutation. Retirement does not change charging sessions
or `provider_plan_selections`: selections remain session-derived history and
are not authoritative subscription-validity records.

## Removing upcoming prices

Upcoming prices can be removed one version at a time until they start. The
[removal plan](../../src/features/charging-plans/model/upcomingRemoval.ts) decides the
result for both the confirmation and the saved change:

- Earlier prices that reach the removed ones continue to the end of the removed period,
  which can be no end at all. If stored versions overlap, they do not end sooner than
  before, except where the next prices start. Otherwise only the removed version changes: a gap may
  get longer, the tariff may start later, or it is retired if its earlier prices have
  ended and nothing follows.
- The only version of a tariff cannot be removed; the tariff is deleted instead.
- If the continued monthly fee would overlap that of another tariff, removing is
  refused and the confirmation explains the conflict instead of offering it. The app
  does not resolve it, because it does not know the contract.

One transaction soft-deletes the version and then extends the earlier one, queued in
that order. Supabase rejects overlapping versions and receives one change at a time,
so the reverse order would be refused. Between the two uploads the server briefly has
a gap. Sessions dated in the removed period and their tariff selections stay unchanged,
as with retirement.

## Reusing retired history

Fully retired timelines are immutable through normal edit, promotion, and
successor workflows. Creating a tariff from retired history
uses the ordinary create path with a new plan row and ID. It copies the final
effective version's provider, tariff name, affiliation, notes, and available
prices and fees, but not ownership, dates, timestamps, deletion state, or
the retired row's identifier. The new row therefore preserves the historical
inactive gap and is subject to the ordinary overlap and paid-tariff rules.

Retirement does not rewrite a session's plan ID, price snapshot, or stored
total. A retired version remains available when creating or editing a plan
session whose selected UTC date falls inside its historical validity interval;
the version cannot price a later date.

See [session eligibility](sessions.md#session-provider-and-tariff-eligibility)
and [fee reconstruction](analytics.md#lifetime-overall-price) before changing
how historical versions are retained.

## Code and tests

- [Provider choice](../../src/features/charging-plans/components/TariffForm.tsx) · [duplicate recovery tests](../../src/features/charging-plans/components/TariffForm.test.tsx)
- [Atomic changes](../../src/features/charging-plans/services/tariffTimeline.ts) · [tests](../../src/features/charging-plans/services/tariffTimeline.changes.test.ts)
- [Timeline rules](../../src/features/charging-plans/model/tariffTimelineRules.ts) · [tests](../../src/features/charging-plans/model/tariffTimelineRules.test.ts)
- [Paid switch eligibility](../../src/features/charging-plans/model/paidTariffSwitch.test.ts) · [confirmation and rollback](../../src/features/charging-plans/services/tariffTimeline.test.ts)
- [Stored tariff workflows](../../src/features/charging-plans/components/TariffList.storedTariffs.test.tsx) · [switch dialog](../../src/features/charging-plans/components/PaidTariffSwitchDialog.test.tsx) · [sign-out handover](../../src/app/App.signOutTariffSave.test.tsx)
