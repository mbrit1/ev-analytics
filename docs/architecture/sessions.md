# Charging sessions

[Architecture overview](../architecture.md)

A receipt keeps the price used at save time ([ADR 006](../adr/006-tariff-snapshots.md)).
For the difference between plan and ad-hoc records see [session identity](data-model.md#session-identity).
For changes to an existing receipt, check [save validation](#save-validation)
and [selection history](offline-sync.md#local-tariff-selection-history)
before changing how a draft resolves the tariff.

## Sessions presentation and continuity

The app shell owns Sessions create/edit form state, captured scroll position,
and post-form focus requests. The Sessions list uses the shared
`PageActionSlab` for one responsive, in-flow Add Session action. Cancelling
creation restores focus only after that live action re-renders; edit completion
or cancellation restores the relevant session context without a stale-node,
document-body, or arbitrary-control fallback. This state belongs to the
signed-in account: signing out or changing the account closes the form and
clears pending scroll and focus requests, while a token refresh keeps it.

Sessions intentionally retains chronological month groups and native whole-card
buttons inside `Slab`. It does not adopt Tariffs hashes, `EntitySlab`, overflow
actions, or responsive action overlays. Month headings form the section
hierarchy, card names use current formatted session values, and unavailable
measurements remain unavailable rather than being announced as zero.

Blocking empty-cache loading exposes one polite status while decorative
skeletons stay hidden from assistive technology. Cached refresh failures remain
separate from blocking failure and settled-empty states. Session cards gate
hover-only feedback on fine hover-capable pointers, preserve active and visible
focus feedback, honor reduced-motion preferences, and apply tabular numerals
only where they improve scanning. Malformed locally persisted timestamps render
as `Date unavailable` without inventing a time.

## Optional fees on ad-hoc receipts

When creating or editing a session, **Session fee** and **Other fees** accept
whole euro amounts or one or two decimal places after a comma or dot. Use
ASCII digits and at most one leading or trailing € symbol. Ordinary, nonbreaking
and narrow nonbreaking spaces are allowed at the edges and between € and the
amount. For example, `5`, `5,0`, `€5,00` and `5.00 €` all mean 500 cents.

Grouped amounts require a decimal part, one to three leading digits and groups
of three separated by the opposite punctuation, as in `1.234,56 €` or
`€1,234.56`. Ambiguous amounts such as `1.234`, signs, exponents, extra decimal
places and trailing text block saving. Each fee and the full receipt must fit
in 0–2,147,483,647 cents. The form keeps invalid text and focuses the first
invalid field so it can be corrected before any local write. Pasted line breaks
appear as `↵` and block saving so that separate lines cannot become one number.

A blank field omits the fee. An explicit zero records zero cents. Editing an
unrelated field preserves the original itemization, including zero-total items.
Changing the Other fees amount replaces the items with a single amount, and
clearing it removes them. Per-kWh input follows its own precision rules.

## Session entry assistance

Session entry derives its help from the signed-in user's local sessions, so it
works offline. Up to four [recent providers](../../src/features/charging-sessions/model/recentProviders.ts)
with a tariff on the selected date can restore the last tariff and charging rate.
[Odometer guidance](../../src/features/charging-sessions/model/sessionOdometerGuidance.ts)
compares an odometer value with other values by UTC day: against their order, and
against a distance of 1.500 km per day. The warning is advisory. A save whose
warning has not been shown is held once, and saving again stores the value.

## Session provider and tariff eligibility

Plan-mode session entry offers same-owner providers that have an active tariff
version effective on the entered UTC date, using the half-open interval
`[valid_from, valid_to)`. Provider and tariff loading remains distinct from a
settled empty result. When a draft becomes ineligible, its provider and tariff
bindings are cleared while unrelated draft fields remain intact. Historical
edits can retain their original provider, tariff, selection IDs, and pricing
snapshot when the active tariff is unavailable; unchanged pricing remains
snapshot-based. Auth-owner changes invalidate stale choices and pending
submissions. See [tariff validity](tariffs.md#validity-and-base-fees) for the provider rules.

### Charging rates and receipt prices

[`getRatePrice` and `listPricedRates`](../../src/features/charging-sessions/model/chargingRates.ts)
are the only mapping from a charging rate to a tariff version price. The rate
picker and receipt preparation both use it. A missing price makes a rate
unavailable; zero is a free rate. Receipt preparation derives the applied price,
total and price snapshot from the selected tariff version and refuses an
unavailable rate. The form does not supply a snapshot for a saved tariff.

### Recorded rate while editing

While provider, tariff and visible date match the receipt, the edit form offers
the recorded rate at its recorded price, even if the tariff no longer has a price
for it. The price is marked as recorded when the tariff has a different price or
none, as in `0,45 €/kWh recorded`. [`getRecordedPricePerKwh`](../../src/features/charging-sessions/model/recordedPrice.ts)
supplies it to the form and to receipt preparation: the applied price first, then
the price snapshot. Zero is a recorded price. Without either, saving is refused.

All other rates show the prices of the tariff version on the selected date, and
choosing one reprices the receipt. A deleted tariff offers only the recorded rate.
This also holds when its version is deleted while the form is open, or when the
user comes back from another provider: the form keeps the receipt's tariff instead
of selecting the only remaining one.
When a new date or tariff has no price for the selected rate, the form selects the
first priced rate and announces it. Returning to the receipt's provider, tariff
and date restores the recorded rate even if the user explicitly selected it before
the detour. A different explicit choice still takes precedence when available.

### Ad-hoc charging type

The session form offers a required AC/DC choice for ad-hoc pricing. New forms start with AC; ad-hoc edits initialize from the saved type. The ad-hoc type draft remains separate from the plan charging rate so plan normalization cannot overwrite it during pricing-source detours. Submission uses the active mode's type. Drafts last only while the form is mounted; a fresh form starts from its normal defaults. This choice uses the existing session persistence path and does not change prices or snapshots.

## Save validation

### Billing provider on an ad-hoc receipt

New or materially changed ad-hoc sessions are rejected when their billing
provider exactly matches an active saved tariff for their UTC session date:
trimmed, case-insensitive `provider_name_snapshot` equals a non-deleted
same-user provider name and that provider has any non-deleted applicable plan.
The match deliberately does not use `provider_id`, CPO text, or fuzzy matching.
An existing ad-hoc session is grandfathered only when an edit keeps its
normalized billing-provider text and timestamp unchanged; a change to either
field rechecks the rule. UI guidance is attached to the billing-provider field,
not the optional CPO field.

### Tariff version on a plan receipt

For an existing plan receipt, `hasPlanPricingIdentityChanged` checks the
provider ID, tariff version ID, exact session timestamp, charging type and
pricing context (defaulting to `standard`). Changing any of these triggers
repricing. Changing only billed kWh recalculates the total using the stored
rate and session fee. The provider must still belong to the same owner.

`saveSession` refuses a new plan session, or an edit that changes the pricing,
when the stored tariff version was deleted, does not apply at the session
timestamp, or belongs to another user or provider. The check runs in the save
transaction, so another tab cannot remove the version unnoticed, and a refusal
writes no selection, session or outbox entry. Prices are not compared: if the
version still applies, the price calculated before the save is kept. Edits that keep
the original pricing skip the check, as do ad-hoc sessions.

The form then stays open with its entries and shows the refusal on the Plan
field. Focus moves to that field, or to the provider when the plan has nothing
to choose. Until the user changes the provider, date or pricing source, the form
does not select the provider's only remaining tariff by itself. It reacts the
same way when its own check before saving finds no applicable version, but then
drops the message once the tariff data covers the date.

## Code and tests

- [Session entry](../../src/features/charging-sessions/components/SessionForm.tsx) · [retirement and historical edit tests](../../src/features/charging-sessions/components/SessionForm.test.tsx)
- [Receipt transaction](../../src/features/charging-sessions/services/sessionService.ts) · [tests](../../src/features/charging-sessions/services/sessionService.test.ts)
- [Charging rates](../../src/features/charging-sessions/model/chargingRates.ts) · [tests](../../src/features/charging-sessions/model/chargingRates.test.ts)
- [Rate choices](../../src/features/charging-sessions/components/buildChargingRateOptions.ts) · [recorded rate tests](../../src/features/charging-sessions/components/SessionForm.recordedRate.test.tsx)
- [Tariff eligibility in the form](../../src/features/charging-sessions/components/SessionForm.tsx) · [tests](../../src/features/charging-sessions/components/SessionForm.tariffBoundary.test.tsx)
- [Account changes](../../src/app/App.tsx) · [tests](../../src/app/App.sessionOwnerChange.test.tsx)
