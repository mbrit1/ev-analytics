# Current Architecture

This document maps the architecture implemented in the repository today. It describes how the pieces fit together; it is not a roadmap or a substitute for the rationale preserved in [architecture decision records](./adr/). When this guide and the code disagree, the code and schema are authoritative and this guide must be corrected.

## System Overview

EV Analytics is a client-rendered React PWA with an offline-first data path. Dexie/IndexedDB is the application's operational data store, while Supabase provides authentication and private remote persistence. An authenticated sync runtime hydrates selected remote tables into Dexie and replays locally queued mutations to Supabase.

```mermaid
flowchart LR
  UI["React feature UI"] --> Service["Feature service"]
  Service --> Transaction["Dexie transaction"]
  Transaction --> Domain["Local domain table"]
  Transaction --> Outbox["sync_outbox"]
  Domain --> LiveQuery["Dexie live query"]
  LiveQuery --> UI
  Outbox --> Runtime["Authenticated sync runtime"]
  Runtime --> Supabase["Supabase with RLS"]
  Supabase --> Hydration["Initial hydration"]
  Hydration --> Domain
```

Hosting is intentionally separate from the data architecture. Vite builds the SPA and Wrangler deploys it as Cloudflare Workers static assets, as recorded in [ADR 007](./adr/007-cloudflare-workers-static-assets.md).

## Code Ownership and Dependencies

The repository uses four application layers:

| Layer | Owns | May depend on |
| --- | --- | --- |
| `src/app` | Application shell, authentication gating, top-level navigation, feature composition, and sync-runtime lifecycle | Feature public APIs, shared UI, and infrastructure types needed for composition |
| `src/features/<domain>` | Domain UI, hooks, models, validation, and workflows | Its own internals, `shared`, approved `infra` interfaces, and another feature's public `index.ts` API |
| `src/shared` | Domain-agnostic UI primitives and pure utilities | Other shared modules and platform/library APIs; never features |
| `src/infra` | Dexie schema, Supabase client, and mock adapters | Platform/library APIs; never features |

ESLint enforces the feature/shared/infra import boundaries in [`eslint.config.js`](../eslint.config.js). Cross-feature consumers must use the target feature's `index.ts`, which keeps each feature's internal components, hooks, services, and models private by default.

A representative dependency path is the Analytics flow:

1. [`AnalyticsPage`](../src/features/analytics/components/AnalyticsPage.tsx) calls the analytics hook.
2. [`useMonthlySessionSpend`](../src/features/analytics/hooks/useMonthlySessionSpend.ts) imports `useSessions` through the `charging-sessions` feature API.
3. [`useSessions`](../src/features/charging-sessions/hooks/useSessions.ts) reads through the charging-session service and subscribes with Dexie `useLiveQuery`.
4. The service depends on the database types and tables exported by [`src/infra/db`](../src/infra/db/index.ts).

The app shell may compose and lazy-load feature UI. Domain behavior remains inside feature services rather than moving into `src/app`.

## Tariffs navigation and overlays

The controller in `src/app/tariffLocation.ts` owns the active tab, Tariffs
form, list position, focus request and browser history. The shell subscribes
through `useTariffLocation` and supplies the settled user identity and its
owner signal. The charging-plans feature resolves owner-scoped data, supplies
native anchors and performs scrolling and focus once the target is available.

`#tariffs` is the list and `#tariffs/edit/<encoded logical key>` the editor.
Below it, `/scheduled/<version ID>` opens one upcoming version and `/new` the
form for adding upcoming prices. All of them can be loaded directly. Switching
between prices replaces the same editor entry.
Cancel goes Back only to a known list predecessor. Saving an edit replaces
the editor with the list. Add tariff stays on the existing list entry throughout.
See [ADR 011](adr/011-tariffs-navigation-and-overlays.md) for the history and
account-change rules.

Current tariff cards use the shared `EntitySlab` structure with a sibling
overflow trigger; retired history remains read-only. Tariffs uses the shared
`PageActionSlab` for its create action. Known providers use the shared
`TactileMatrix`; its `Provider` radiogroup preserves provider IDs, keyboard and
pointer selection, and required validation while staged new
providers retain their separate text-input workflow.

Exceptional actions remain feature-local: below 768 CSS pixels, or whenever
pointer/hover capability is coarse, absent, or ambiguous, the body-portalled
sheet is used; regular fine-pointer/hover layouts use the body-portalled,
visual-viewport and dock-aware popover. Both preserve action identity and
trigger restoration. Retire and Delete are separate destructive confirmations.
Removing upcoming prices belongs to their editor instead, where Delete tariff takes
its place if the tariff has no other version. After a removal the list focuses the
tariff, opening the retired section if it moved there; after a deletion there it focuses
Add tariff. After a deletion from the list it focuses the next tariff, else the previous
one, else Add tariff, without scrolling. Only one Tariffs modal owns inert background, scroll lock, Escape, and focus at a
time. Provider-conflict recovery is an app-shell exclusion handshake and cannot
overlap a Tariffs modal.

The shared `PageActionSlab` owns the common heading and description hierarchy
and the standard responsive primary-button presentation, including its
accessible name and optional live button ref. Each consumer owns action copy, visibility,
callback behavior, and focus-restoration state. The page-action surface is part
of the current design baseline after independent Tariffs and Sessions adoption.
Tariffs entity navigation, provider
matrix usage, and action-overlay geometry remain local exceptions. `EntitySlab`
stays domain-neutral and opt-in; no Tariffs navigation or action policy enters
the shared layer.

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

### Optional fees on ad-hoc receipts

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
works offline. Up to four [recent providers](../src/features/charging-sessions/model/recentProviders.ts)
with a tariff on the selected date can restore the last tariff and charging rate.
[Odometer guidance](../src/features/charging-sessions/model/sessionOdometerGuidance.ts)
compares a reading with other readings by UTC day: against their order, and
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
submissions. Tariff creation continues to expose retained active providers and
normalized duplicate-name recovery reuses the existing provider identity.

## Local Write Path

User-visible mutations are local-first:

1. A form or application action invokes a feature service.
2. The service validates and prepares the domain record, including ownership, timestamps, soft-delete state, and pricing snapshots where applicable. Tariff creation may also stage a new provider; `TariffList` assigns the same authenticated user and generated provider ID to both records.
3. A single Dexie transaction writes the domain table and a complete replay payload to `sync_outbox`. Session saves can update `sessions`, `provider_plan_selections`, and their outbox entries in the same transaction. As a specific subcase, staged provider-and-tariff creation covers `providers`, `charging_plans`, and `sync_outbox` in one transaction, writes the provider row and outbox entry before the tariff, rolls back on any local failure, and surfaces local duplicate names for selecting the matching provider instead.
4. Dexie commits locally without waiting for connectivity. Hooks backed by `useLiveQuery` react to the committed local state, so the UI updates immediately and can mark pending session rows from the outbox.
5. The sync runtime subscribes to committed outbox insertions and requests an outbox pass after the transaction completes.
6. The sync engine replays ready payloads to Supabase with idempotent upserts. It removes an outbox row only after Supabase accepts it.

Deletes are soft deletes: services set `deleted_at`, store the changed row locally, and queue the full payload. Active queries filter those rows out while the deletion marker remains available for remote replay.

This is “optimistic” from the user's perspective because remote persistence is deferred, but the UI observes a successful local commit rather than an uncommitted in-memory guess. The authoritative implementation is in the [charging-session service](../src/features/charging-sessions/services/sessionService.ts), [charging-plan service](../src/features/charging-plans/services/planService.ts), and [provider service](../src/features/charging-plans/services/providerService.ts). The charging-plan service writes every tariff change through the [tariff timeline module](../src/features/charging-plans/services/tariffTimeline.ts), which saves versions and their queue entries in one transaction.

## Reads, Hydration, and Reconciliation

### Local reads

Domain screens read from Dexie. Feature hooks scope records to the authenticated `user_id`, omit soft-deleted rows, and use `useLiveQuery` where the UI must react to local writes or hydration. Analytics consumes the same local session stream, so it remains available offline and includes unsynchronized local sessions.

### Authenticated synchronization

[`App`](../src/app/App.tsx) starts the sync runtime only for an authenticated user.
The runtime hydrates on startup and processes the outbox even after a failed
pull. Browser `online` events and committed outbox insertions request another
pass. Returning to the app while online repeats the pull and then the replay, so
changes from other devices arrive without a reload. If the app reopens offline,
the next pass repeats the pull. Overlapping triggers coalesce into one rerun. An
explicit retry requests a sync pass. After successful hydration, that pass can
replay queued writes without another download. If hydration fails or replay detects a missing
local session receipt, the next pass repeats the pull.

Hydration and outbox replay require the browser's Web Locks API to hold a
database-scoped cross-runtime exclusion lock. If the lock is unavailable, sync
logs `SyncExclusionUnavailableError` and skips both operations for that cycle;
local writes continue to persist in Dexie and remain queued in the outbox. See
[sync exclusion troubleshooting in the infrastructure
runbook](./infrastructure-runbook.md#sync-exclusion-unavailable).

Runtime disposal aborts later synchronization phases and local bookkeeping after asynchronous boundaries. Sign-out waits for the disposed runtime's active pass to quiesce before atomically clearing local user data, so a delayed hydration response cannot repopulate Dexie after logout cleanup.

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
[ADR 010](./adr/010-provider-conflict-reconciliation.md).

The recovery database upgrade adds local-only durable completion evidence. It is
a forward-only runtime floor: the upgrade closes open older Dexie connections,
but an older bundle can subsequently reopen the database and is unsupported.
Rollback may disable recovery UI and service entry points, but retains the
upgraded database, replay guards, and local-writer guards; forward repair is
required after recovery has been used.

Initial hydration pulls `providers`, `charging_plans`, and remote `charging_sessions` without clearing local tables or the outbox. The engine handles remote error responses, validation and local write failures per table. There is no general multi-writer merge.

Provider refresh applies only the authenticated owner's rows. After download,
one abortable transaction checks local ownership and the outbox before writing.
It skips IDs held by another owner or covered by this owner's queued provider
writes, even if the local row is missing. Other IDs can refresh, including a
canonical provider with the same name. Tariff references stay unchanged until
explicit conflict confirmation. A pending tariff alone does not prevent refresh
after the last provider write is acknowledged. See
[ADR 005](./adr/005-outbox-sync-strategy.md#provider-reconciliation).

Tariff refresh checks local ownership and pending changes in the same abortable
transaction that writes downloaded versions. A queued insert, edit or deletion
protects the owner's latest local version, even while an upload is delayed,
blocked or awaiting recovery. Other versions continue to refresh. See
[ADR 005](./adr/005-outbox-sync-strategy.md#tariff-version-reconciliation).

A tariff upload is a complete row. Cleared prices, notes and affiliation are sent
as `null`, because an upsert leaves omitted columns unchanged. Affiliation text
travels in a JSON wrapper, described in
[ADR 014](./adr/014-affiliation-wire-format.md). A queued change that the server
refused for plain affiliation text is uploaded again.

`provider_plan_selections` can be written locally and replayed remotely, but the current initial hydration does not pull that table. Charging sessions retain selection identifiers and immutable price/name snapshots needed for historical rendering. This limitation and retry behavior are documented in [ADR 005](./adr/005-outbox-sync-strategy.md).

### Pending charging sessions

The [sync engine](../src/features/offline-sync/services/syncEngine.ts) validates
and normalizes the entire session response before opening a short, abortable
Dexie write transaction over `sessions` and `sync_outbox`. It reads pending
session IDs for the authenticated owner and checks local ownership in that
transaction. It writes only the owner's unprotected receipts and never overwrites
another owner's row. Any queued insert, edit or soft delete protects the latest
local receipt, including during backoff, dependency waits and terminal failures.
An active download therefore cannot make a pending deletion visible again.
Hydration leaves queue payloads and retry metadata intact.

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

### Local provider-plan selection history

Covering-selection lookup uses half-open intervals and chooses across all plans
by `valid_from DESC, id DESC` before checking plan compatibility. Session
persistence works out the selection inside its Dexie transaction, after
rechecking that the tariff version still applies (see [Data Model](#data-model)).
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
convergence remain outside these local guarantees. [ADR 012](./adr/012-provider-plan-selection-reconstruction.md) records the accepted same-user continuity requirement and its acceptance boundary.

### Retry and failure behavior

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
would upload last and undo the newer one. Plan selections wait only for earlier
changes to the same selection. Other providers and selections continue. A
rejected overlap holds nothing up, so a correction can replace it, even in the
pass that rejected it. Neither does a waiting change that is also blocked by a
parent, because a rejected parent may never be released. Providers have no such
order because the app cannot edit them after creation.
[ADR 005](./adr/005-outbox-sync-strategy.md) records the reasons.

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

The [banner](../src/app/UploadRecoveryBanner.tsx) explains unsent work on every
authenticated page. Its facts come from the owner's outbox through
`describeUploadRecovery` in the [sync engine](../src/features/offline-sync/services/syncEngine.ts),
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
[runtime](../src/features/offline-sync/services/syncRuntime.ts). It rechecks
connectivity, Web Locks, the session, queue ownership and eligibility, then
requests one ordinary pass. Requests during a running pass join a single rerun.
A request alone never clears an entry.

### Sign-out isolation

Both header controls call [Auth](../src/features/auth/hooks/useAuth.tsx).
The [guard](../src/features/auth/services/signOutGuard.ts) admits one explicit
attempt at a time in this app instance. It checks the current session and reads
the entire Dexie outbox directly, repeating both checks immediately before
execution. Any entry blocks sign-out, including delayed uploads, dependent
writes, deletions and terminal failures. Unreadable state, unexpected ownership
or an identity change stops the attempt without disclosing details. A token
refresh for the same owner leaves the sync runtime running.

[Sign-out feedback](../src/app/useSignOutFlow.ts) supports cancellation until
execution begins. Check again only reads state. Retry sync requests an ordinary
runtime pass after rechecking eligibility. Provider review requires a typed
conflict and both current identifiers. Recovery never resumes sign-out.

Production calls Supabase sign-out with the existing default scope, then drains
the runtime and calls [clearLocalUserData](../src/infra/db/db.ts) on success.
An SDK request that takes longer than ten seconds counts as failed, so the owner
can keep working. Its late success never clears local data. A cleanup failure
after SDK sign-out is reported on the login screen and stays visible after
signing in until the next sign-out attempt.
Development mocks drain and clear before SDK sign-out. Local cleanup clears
all four domain tables, the outbox and reconciliation records in one transaction.
Session expiry alone never authorizes cleanup.

As described in [ADR 013](./adr/013-local-data-ownership-and-safe-sign-out.md),
a write committed after the final check can still race cleanup. An empty queue
does not guarantee a complete restore. Lost SDK replies and interrupted cleanup
remain unresolved. See [recovery guidance](./infrastructure-runbook.md#blocked-sign-out).

## Data Model

The canonical local model and Dexie versions live in [`src/infra/db/db.ts`](../src/infra/db/db.ts). The canonical clean-import remote schema, constraints, indexes, foreign keys, and RLS policies live in [`supabase/schema.sql`](../supabase/schema.sql). Do not duplicate those complete definitions in documentation.

| Concept | Local Dexie | Remote Supabase | Important behavior |
| --- | --- | --- | --- |
| Provider | `providers` | `providers` | User-owned, unique active name, soft-deleted; names are trimmed and nonblank, at most 120 Unicode characters, and contain no control characters. The contract is enforced before local persistence and by Supabase. |
| Charging plan version | `charging_plans` | `charging_plans` | Half-open date-bounded pricing version; non-deleted same-name versions cannot overlap, and at most one non-deleted positive monthly-fee version can be active at a time per user/provider |
| Provider plan selection | `provider_plan_selections` | `provider_plan_selections` | Validity history with a price snapshot; replayed by the outbox but not initially hydrated |
| Charging session | `sessions` | `charging_sessions` | Plan session linked to a saved provider and plan, or unlinked ad-hoc session with billing-provider, optional CPO, and price snapshots |
| Pending mutation | `sync_outbox` | None | Local-only durable replay queue with action, payload, timestamps, retry metadata, and error state |

Shared UUIDs identify the same domain rows locally and remotely. Supabase RLS restricts every remote domain table to `auth.uid() = user_id`, as recorded in [ADR 004](./adr/004-supabase-auth-and-rls.md).

Charging sessions use a mode-discriminated identity contract. Plan sessions require a saved `provider_id` and `tariff_plan_id` and cannot carry ad-hoc pricing. Ad-hoc sessions require `provider_id`, `tariff_plan_id`, and `plan_selection_id` to be null; their nonblank `provider_name_snapshot` is the billing provider, while `ad_hoc_pricing.cpoName` is optional charging-station-operator context. Saving an ad-hoc session does not create a provider, charging plan, or plan-selection row. The mode/linkage invariant is represented by the local discriminated union, validated during remote hydration, and enforced by Supabase constraints.

The session form offers a required AC/DC choice for ad-hoc pricing. New forms start with AC; ad-hoc edits initialize from the saved type. The ad-hoc type draft remains separate from the plan charging rate so plan normalization cannot overwrite it during pricing-source detours. Submission uses the active mode's type. Drafts last only while the form is mounted; a fresh form starts from its normal defaults. This choice uses the existing session persistence path and does not change prices or snapshots.

Charging-plan validity is `[valid_from, valid_to)`; a null `valid_to` is open
ended. Non-deleted plans with `monthly_base_fee > 0` have a provider-level
one-paid-tariff invariant, while zero-fee definitions may overlap. The local
charging-plan service validates the invariant within its mutation transaction,
and the remote exclusion constraint validates it again on replay. If a new paid tariff
overlaps exactly one earlier paid tariff, an explicit forward switch closes the
incumbent at the candidate start, queues the incumbent `UPDATE`, then queues
the candidate `INSERT` in the same local transaction. Ambiguous overlaps need
manual date repair; the application does not infer a restoration of a prior
paid tariff.

A logical tariff groups non-deleted plan versions by provider ID and normalized
tariff name. Its lifecycle is derived from the half-open UTC timeline rather
than stored: it is current when a version applies on the UTC day, scheduled
when only a future version exists, ending today when its final current version
closes at the next UTC boundary, and retired when neither current nor future
versions exist. The UI presents the stored exclusive `valid_to` as the
inclusive final active date.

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
from price matching. The
tariff calendar day rolls over at UTC midnight, not local midnight, so in Central
Europe it changes at 01:00 or 02:00 local time. An open app re-reads the day on a
timer and again when it becomes visible, is restored, or regains focus. Session
pricing does not use this day: it resolves the version for the date entered on
the session.

A start date can hold only one version of a logical tariff, so adding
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

Every change the user makes to a tariff timeline goes through one function,
`changeTariff` in the
[tariff timeline module](../src/features/charging-plans/services/tariffTimeline.ts).
The caller passes the kind of change, its values and, unless it adds a tariff, the
tariff as the user saw it. The
[change model](../src/features/charging-plans/model/tariffChanges.ts) turns this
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
  [ADR 009](./adr/009-provider-active-tariff-invariants.md) applies separately.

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

Retirement is an atomic local mutation of one logical tariff. The service
applies the rules above and requires that a version applies on the UTC day the
user confirmed. One Dexie transaction closes the
current version at the next UTC day boundary, soft-deletes later scheduled
versions, and queues every changed plan in `sync_outbox`; any failed write
rolls back the complete mutation. Retirement does not change charging sessions
or `provider_plan_selections`: selections remain session-derived history and
are not authoritative subscription-validity records.

Upcoming prices can be removed one version at a time until they start. The
[removal plan](../src/features/charging-plans/model/upcomingRemoval.ts) decides the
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
a gap. Sessions dated in the removed period and their plan selections stay unchanged,
as with retirement.

Fully retired timelines are immutable through normal edit, promotion, and
successor workflows. Creating a tariff from retired history
uses the ordinary create path with a new plan row and ID. It copies the final
effective version's provider, tariff name, affiliation, notes, and available
prices and fees, but not ownership, dates, timestamps, deletion state, or
the retired row's identifier. The new row therefore preserves the historical
inactive gap and is subject to the ordinary overlap and paid-tariff rules.

New or materially changed ad-hoc sessions are rejected when their billing
provider exactly matches an active saved tariff for their UTC session date:
trimmed, case-insensitive `provider_name_snapshot` equals a non-deleted
same-user provider name and that provider has any non-deleted applicable plan.
The match deliberately does not use `provider_id`, CPO text, or fuzzy matching.
An existing ad-hoc session is grandfathered only when an edit keeps its
normalized billing-provider text and timestamp unchanged; a change to either
field rechecks the rule. UI guidance is attached to the billing-provider field,
not the optional CPO field.

`saveSession` refuses a new plan session, or an edit that changes the pricing,
when the stored tariff version was deleted, does not apply at the session
timestamp, or belongs to another user or provider. The check runs in the save
transaction, so another tab cannot remove the version unnoticed, and a refusal
writes no selection, session or outbox entry. Prices are not compared: if the
version still applies, the price calculated by the form is kept. Edits that keep
the original pricing skip the check, as do ad-hoc sessions.

The form then stays open with its entries and shows the refusal on the Plan
field. Focus moves to that field, or to the provider when the plan has nothing
to choose. Until the user changes the provider, date or pricing source, the form
does not select the provider's only remaining tariff by itself. It reacts the
same way when its own check before saving finds no applicable version, but then
drops the message once the tariff data covers the date.

Money values, including session totals and per-kWh prices, are integer cents. Energy values are decimal kWh. Timestamps are stored as UTC-capable instants; charging-plan validity uses date values. Optional measurements remain absent when unknown rather than being converted to zero. Session pricing snapshots preserve historical display and calculation inputs even when plans later change or are deleted; see [ADR 006](./adr/006-tariff-snapshots.md).

Retirement does not rewrite a session's plan ID, price snapshot, or stored
total. A retired version remains available when creating or editing a plan
session whose selected UTC date falls inside its historical validity interval;
the version cannot price a later date.

## Analytics Semantics

The current Analytics slice is calculated in the browser from local charging sessions. [`useMonthlySessionSpend`](../src/features/analytics/hooks/useMonthlySessionSpend.ts) consumes `useSessions`, and [`calculateMonthlySessionSpend`](../src/features/analytics/model/monthlySessionSpend.ts) performs the aggregation.

The page uses a vertical layout on mobile and a wide layout on desktop: the Analytics period selector, one summary slab (Session spend, Billed energy, Average session price) with integrated previous-period changes, then the comparison chart and Billing providers slab side by side when the available content width reaches 68rem, and finally the separately labelled lifetime Overall Price. The chart and providers stack below that width. The comparison plotting track grows from 72px to 144px only in the side-by-side layout, retaining proportional bars on a shared zero baseline. Summary values stack on narrow screens. The initial selection is the current calendar month. Desktop makes the selected month primary, with previous/next controls and a month-label button opening a month/year chooser. A compact Other ranges control reveals trailing 7 Days, 30 Days, 3 Months, and Year choices only when opened. In desktop rolling-range mode, only the active range label and Other ranges control remain; month navigation is hidden, and the popup can restore the remembered Calendar Month. Rolling ranges stay relative to today, with no historical block navigation. Mobile uses compact month-first controls with month arrows, a tappable month label opening a month/year bottom sheet, and an overflow control opening the modal Analysis period sheet. The sheet offers Calendar Month and all four presets, marks the active choice, traps focus and background interaction, and restores trigger focus on dismissal. Mobile rolling mode shows only its active range label and overflow control. Existing app-shell dock clearance allows the final Analytics card to scroll completely above the fixed navigation. The selector owns one quiet inclusive date-range and progress line, with an accessible description on the controls. Desktop places this range beside the selected month or preset label and wraps it below the selection before squeezing 44px controls; mobile keeps the range beneath the controls. The summary is visibly headed “Summary”; its accessible name retains the selected month or preset, exact inclusive dates, and progress state.

The rules are intentionally narrow:

- [`createAnalyticsPeriod`](../src/features/analytics/model/analyticsPeriods.ts) is the shared definition passed to both the local aggregation hook and summary presentation. A selected month uses local-midnight boundaries; a current month ends at tomorrow's local midnight, including all of today and excluding future calendar days, while completed months cover the full month. Every trailing preset ends at tomorrow's local midnight exclusively. 7 Days starts six local calendar days before today; 30 Days starts twenty-nine days before today; 3 Months and Year subtract three and twelve calendar months from the exclusive end, with destination month-end clamping. These operations use local calendar arithmetic across daylight-saving changes, not fixed elapsed durations.
- The selector displays the actual inclusive date range and marks ranges containing today as in progress. The current calendar month is labelled “Month to date.” The summary heading's accessible name retains this scope while the visible slab stays focused on its metrics. Calendar-month mode starts on the current month, permits earlier months, and disables future navigation. Switching to a preset retains the last calendar month; midnight refreshes time-dependent boundaries without changing the selected mode or month. Year means a trailing twelve calendar months, not year to date.
- Soft-deleted sessions are excluded. The session query filters them, and the aggregation defensively excludes them again.
- Selected-period session spend is the sum of each included session's snapshotted `total_cost`, which is already stored in integer cents. The aggregation does not independently add monthly plan fees or recalculate historical prices from current plans.
- Billed energy uses `kwh_billed`, meaning energy reported by the charging provider. It is not interchangeable with optional `kwh_added`, which represents energy added to the battery.
- Only finite, positive billed-energy values contribute to the energy total. If no included session has a valid billed value, billed energy is unavailable (`null`), not zero. The result records how many sessions supplied valid billed energy so partial coverage can be disclosed.
- Costs must be finite, nonnegative integer cents; an invalid recorded cost makes spending and average price unavailable. Average session price divides total stored session spending by billed energy only with complete valid cost and energy coverage, rounding only for display. Free sessions can produce a valid zero price.
- A loaded empty period shows zero spend and session count, with unavailable energy and average price. Loading and session-query errors suppress metric values and have distinct states. Reactive local edits, including unsynchronized writes, update the selected period summary.
- The page refreshes time-dependent ranges at local midnight. Lifetime Overall Price retains its existing calculation and remains independent of the selected summary period.

### Previous-period comparison

The previous window is derived from the resolved selected period. It covers the same
number of local calendar days. Rolling ranges and completed calendar months use
the adjacent preceding window. Month to date normally starts its comparison on the
first day of the previous month. If that month is too short, the comparison extends
backward from its end to match the selected day count. The summary displays
the inclusive previous dates once and explains this extension when it occurs.
Each metric shows its previous value and a neutral absolute change when comparable.
Spending and billed energy also show a percentage when coverage is complete and
the previous value is nonzero. Weighted price uses the absolute difference between
the unrounded rates. Partial billed energy includes the measured session count;
an empty previous period has a shared no-comparison message. The integrated
comparison appears for every preset on desktop and mobile.

### Period comparison chart

The chart renders exactly the selected and previous windows defined above for
Calendar Month and all rolling presets, including 7 Days and 30 Days. Both
windows show their exact inclusive dates, with an in-progress label when
applicable. The chart and Summary read the same two aggregates from
`useMonthlySessionSpend`, so local unsynchronized edits and midnight refresh
update both without a separate query or a wider historical calculation.

The native metric selector defaults to Spending and retains its selection
across range changes. Switching between Spending, Energy and Price/kWh keeps
both date windows fixed. The bars share a zero origin and use the unrounded
metric values; separate text shows the formatted values. Weighted price uses
total recorded session spend divided by billed energy when every session has
valid cost and energy. Partial energy is identified as a known subtotal with
its measured session count. Empty windows say “No sessions”; invalid or
unavailable values have no bar, and valid free charging shows formatted zero.
Loading and query errors suppress stale values.

### Billing providers

The Billing providers slab uses the same owner-scoped local sessions and selected
period as the summary, including 7 Days and 30 Days. It remains independent of
the previous window and lifetime Overall Price. Unsynchronized local edits
update it through the same reactive read path. It groups both plan and ad-hoc
sessions by `provider_name_snapshot`, trimming and collapsing whitespace and
comparing case-insensitively, not by current provider name or charging-station
operator. Renamed snapshots remain separate;
blank snapshots appear as Unknown provider. The newest snapshot supplies display
spelling, with the lexically greater session ID breaking equal-timestamp ties.
Groups default to known billed kWh descending, then normalized name.

The slab shows recorded session spend and provider-billed energy, both without
base fees. Valid positive energy is summed even with partial coverage;
measured and total session counts disclose gaps, and partial totals are labelled
“Known billed energy.” No valid energy is unavailable, not zero; the slab explains
why no provider distribution is shown. Invalid cost makes the affected group and
overall spend unavailable;
free sessions remain valid zero spend. Observed session rates divide recorded
session spending by valid billed kWh only when every included session has a
valid cost and positive billed energy. Incomplete costs or energy make the rate
unavailable; complete free sessions produce a valid zero rate. These observed
rates exclude base fees and do not predict future tariff prices. The heading information control explains this methodology in the established desktop popover or mobile sheet; active coverage and data-quality warnings remain directly visible.
Others pools member costs and energy before division and applies the same
complete-coverage rule, rather than averaging member rates. Loading, query
errors and empty periods have distinct states.

At bottom-dock widths, show up to four named providers and add Others at five
or more. At sidebar widths, show up to five named providers and add Others at
six or more. A labelled native selector sorts by billed energy descending
(default), session spend descending, or price including the base fee ascending.
For a provider without a base fee that price is the observed session rate.
Unavailable values follow valid values, with normalized names breaking ties.
Named and hidden membership stays based on billed energy; sorting applies
within each set, with Others last. The UI explains this restriction so a
price sort does not imply that hidden providers are globally more expensive. The grouping note appears near the header sorting control whenever Others exists; the labelled native selector wraps when the header has insufficient room.
The proportional bar and collapsed list use the same groups and order.
Others opens a bottom sheet at bottom-dock widths and expands inline at sidebar
widths. Both show the member totals while the bar keeps its collapsed grouping.
Only positive known energy sizes segments. Hide the bar for one group or when
there is no positive known total. A fixed palette maps each normalized billing
name to the same color across periods and layouts. Providers can share a color.
Others uses neutral gray. Names and values identify the groups independently of
color. With the sidebar, energy, observed rate and spending align in separate
columns when the card is at least 34rem wide inside its padding; narrower cards,
including those with enlarged text, stack the values below the name. Mobile stacks rate beneath spending and energy beneath the provider name,
including in the Others sheet. Sorting alone does not close Others; a layout
or membership change does. The slab is an Analytics-local pattern.

A provider with a base fee in the selected period also shows a second price,
labelled “incl. base fee”, below the observed session rate. It is session spend
plus base fees divided by billed energy.
[`addProviderBaseFees`](../src/features/analytics/model/providerBaseFees.ts)
adds the fees to the rows, using the fee rules it shares with Overall Price
([ADR 008](./adr/008-overall-price-fixed-cost-authority.md)):

- A calendar month counts in full, also while it is in progress. Rolling ranges
  count only their own days, and a tariff version counts only for the days on
  which it applied.
- A tariff's fee counts in each calendar month with at least one session on it.
  Every session of a month that the period touches is considered, including
  those outside the period.
- Fees belong to the saved provider and are rounded once per provider. If a
  provider has several recorded names, its newest tariff session in the period
  decides which row gets the fees. A row with only ad-hoc sessions gets none.
- Others adds up energy, session spend and fees before dividing.
- Overlapping paid tariffs on counted days, or a missing tariff version in a
  month the period touches, make the second price unavailable for that provider
  and for Others if it is a member. Unreadable tariff history affects every
  provider with a tariff session. The slab states the reason above the list, and
  observed values stay visible. If the observed session rate is unavailable, the
  row shows no second price.

The heading information control lists the fee counted for each provider. The slab
stays in its loading state until sessions and tariff history are both ready; the
Charging Summary does not wait for tariff history. Session spend and the Summary
never include base fees.

### Lifetime Overall Price

Lifetime Overall Price is independently labelled and uses the shared slab
secondary text role for its labels and explanatory notes. The slab keeps its
existing stacked presentation on narrow containers; at 48rem of slab content,
the effective price, billed energy and included spend share one compact row with each label above its value. The Overall price information control stays beside its label, and its fixed-cost explanation stays below its value.
The breakpoint follows the slab's available width rather than the viewport.

[`useOverallChargingPrice`](../src/features/analytics/hooks/useOverallChargingPrice.ts)
combines the same live local session stream with the scoped charging-plan
history needed for fixed costs. It is lifetime-scoped rather than driven by the
month selector, remains available offline, and follows the split authority in
[ADR 008](./adr/008-overall-price-fixed-cost-authority.md).

- Active sessions contribute their stored `total_cost` and provider-billed
  `kwh_billed`. Every active session must have finite, positive billed energy
  or the lifetime KPI is unavailable; this is stricter than the monthly
  partial-coverage rule above.
- Ad-hoc sessions contribute session spend and billed energy but never qualify
  a tariff fee. A plan session qualifies its logical tariff in that local
  calendar month.
- Scoped plan history retains referenced timelines, including soft-deleted
  rows. Fee reconstruction and paid-tariff conflict detection include a
  soft-deleted version that was historically effective, but exclude a scheduled
  version cancelled before its `valid_from`; retired history therefore remains
  usable without accruing cancelled future fees. Applicable fees are prorated
  by the calendar days on which a version applies and round once after all
  lifetime fee contributions are accumulated. The current local calendar month
  counts in full while it is in progress, including days still ahead and price
  changes already scheduled for them; a tariff that ends within that month
  counts only until its end, and later months do not count.
- The final rate divides included spend by total provider-billed energy.
  Missing referenced history or inconsistent qualifying paid history returns an
  unavailable KPI instead of a partial price. Overlapping zero-fee definitions
  and paid history unrelated to a qualifying tariff do not independently make
  the KPI unavailable.

For seeded mock-mode analytics scenarios, see [Mock development in the
infrastructure runbook](./infrastructure-runbook.md#mock-development).

## Security, Hosting, and Operational Sources

- Authentication and remote ownership: [ADR 004](./adr/004-supabase-auth-and-rls.md)
- Offline storage: [ADR 002](./adr/002-dexie-offline-first.md)
- Outbox synchronization: [ADR 005](./adr/005-outbox-sync-strategy.md)
- Session pricing snapshots: [ADR 006](./adr/006-tariff-snapshots.md)
- Overall Price fixed-cost authority: [ADR 008](./adr/008-overall-price-fixed-cost-authority.md)
- Provider active-tariff invariants: [ADR 009](./adr/009-provider-active-tariff-invariants.md)
- Cloudflare hosting: [ADR 007](./adr/007-cloudflare-workers-static-assets.md)
- Environment provisioning and deployment: [infrastructure runbook](./infrastructure-runbook.md)

## Updating This Guide

Update this guide when implemented data flow, ownership boundaries, persistence tables, synchronization behavior, or analytics semantics change. Record why a significant architectural choice changed in an ADR; keep this guide focused on what the system does now.
