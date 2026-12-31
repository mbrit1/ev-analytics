# Navigation and overlays

[Architecture overview](../architecture.md)

The shell owns browser history and the active form. The feature resolves
the requested tariff for the current owner. [Tariff changes](tariffs.md) and
[session form continuity](sessions.md#sessions-presentation-and-continuity)
have separate rules.

## Tariffs navigation and overlays

```mermaid
flowchart TD
  List[Tariffs list] -->|Add| Create[Stay on list entry]
  List -->|Edit| Editor[Push editor entry]
  Editor -->|Switch prices| Switch[Replace editor target]
  Editor -->|Cancel| Known{Known list predecessor?}
  Editor -->|Save| Replace[Replace editor with list]
  Known -->|Yes| Back[Go Back]
  Known -->|No| Replace
```

### History and deep links

The `createTariffLocation` controller owns the active tab, Tariffs
form, list position, focus request and browser history. The shell subscribes
through `useTariffLocation` and supplies the settled user identity and its
owner signal. The charging-plans feature resolves owner-scoped data, supplies
native anchors and performs scrolling and focus once the target is available.

`#tariffs` is the list and `#tariffs/edit/<encoded logical key>` the editor.
Below it, `/scheduled/<version ID>` opens one upcoming version and `/new` the
form for adding upcoming prices. All of them can be loaded directly. Switching
between prices replaces the same editor entry.
Cancel goes Back only if the editor's predecessor ID matches the last list
entry observed by this controller. Otherwise it replaces the editor with
`#tariffs`. A fresh direct link or a reload alone cannot establish that match.
Saving an edit replaces the editor with the list and reveals the saved card.
Add tariff stays on the existing list entry throughout.
See [ADR 011 on location ownership](../adr/011-tariffs-navigation-and-overlays.md#tariffs-location-ownership-refinement-2026-12-27)
for the history and account-change rules.

### List and provider controls

Current tariff cards use the shared `EntitySlab` structure with a sibling
overflow trigger; retired history remains read-only. Tariffs uses the shared
`PageActionSlab` for its create action. Known providers use the shared
`TactileMatrix`; its `Provider` radiogroup preserves provider IDs, keyboard and
pointer selection, and required validation while staged new
providers retain their separate text-input workflow.

### Overlay and focus ownership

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
overlap a Tariffs modal. The sign-out dialog closes before a running tariff save
opens the switch confirmation. See
[sign-out isolation](authentication.md#sign-out-isolation).

### Shared presentation

The shared `PageActionSlab` owns the common heading and description hierarchy
and the standard responsive primary-button presentation, including its
accessible name and optional live button ref. Each consumer owns action copy, visibility,
callback behavior, and focus-restoration state. The page-action surface is part
of the current design baseline after independent Tariffs and Sessions adoption.
Tariffs entity navigation, provider
matrix usage, and action-overlay geometry remain local exceptions. `EntitySlab`
stays domain-neutral and opt-in; no Tariffs navigation or action policy enters
the shared layer.

## Code and tests

- [Location controller](../../src/app/tariffLocation.ts) · [tests](../../src/app/tariffLocation.test.ts)
- [Shell integration](../../src/app/App.tsx) · [tests](../../src/app/App.tariff-editing.test.tsx)
