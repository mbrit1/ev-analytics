# Design Governance Checklist

Use this checklist for every UI-facing change. The default baseline is
[`design-system-baseline.html`](./design-system-baseline.html).

## 1) Token usage
- Surface/background uses sandbox roles (`bg-environment`, `surface-slab`) or their mapped Tailwind tokens (`bg-surface`, etc.).
- Accent interactions use `accent` token family, not ad-hoc hues. Small accent-colored text on slabs uses `accent-text`, which keeps at least 4.5:1 on surfaces and on accent tints up to 15% in both themes. Icons may keep `accent`.
- Typography roles are consistent: primary text for value/headline, secondary text for metadata/labels.
- Use `text-slab-secondary` for secondary labels and notes on `bg-surface`. Maintain at least 4.5:1 for small text. The shared pair is `#6E6E73` on `#FFFFFF` in light mode (5.07:1) and `#8E8E93` on `#1C1C1E` in dark mode (5.22:1).

## 2) Control consistency
- Touch targets meet minimum 44px height for interactive controls.
- Primary actions follow shared emphasis treatment (accent fill, high contrast, strong affordance).
- Secondary actions follow shared contrast treatment (neutral fill or subtle border, not competing with primary).
- Inputs in forms follow the thin-underline paradigm with uppercase meta labels and consistent focus state. The Tariffs provider control is a documented local tactile-matrix exception.

## 3) Shared page-action surface
- A screen with one primary create action uses the shared `PageActionSlab`: it owns the `h1`, associated description, and standard responsive button presentation, accessible name, and optional live button ref. A consumer may instead provide a custom action node.
- The surface remains in normal document flow rather than competing with persistent mobile navigation.
- The action has an accessible name and a minimum 44×44px target. Icon-only compact presentation may reveal its visible label from the `md` breakpoint.
- Tariffs and Sessions own action copy, visibility, callback behavior, and focus-restoration state; shared UI owns only the standard presentation and page-level hierarchy.

## 4) Spacing and rhythm
- Form sections keep consistent vertical rhythm (section spacing + control spacing).
- Dense forms use structured section headings (small uppercase meta hierarchy).
- Action rows align with established slab/form patterns used in the app.
- Across Sessions, Tariffs and Analytics, let the sticky mobile header grow and
  wrap the status and Sign Out group below the brand when it cannot fit beside
  it. Keep the ordinary single-row header and 76px Floating Slab at the reference
  mobile size. Stack dock icons above their labels when available width is tight
  relative to text size. Use the shared adaptive dock-height token for both the
  slab and the main-content reserve, including the bottom inset, lift and
  clearance. Verify the last content can scroll above the dock. Keep the dock
  surface fully opaque: page text must not show through, and backdrop blur
  cannot be relied on to hide it.
- Sessions history is a local exception for enlarged text. Keep the cost
  and billed energy at the trailing edge of the card. Wrap them together below
  the metadata when its text-relative minimum and the recorded values no longer
  fit side by side. Allow long snapshot names to wrap and give oversized EUR
  values line breaks at thousands separators or before the currency. The Sessions
  page action can also wrap below its heading and description. Keep the whole
  card as one edit target and verify focus return, scroll restoration, and
  clearance above the dock.
- Tariffs cards use a text-relative list width to move the separate Actions
  button below the edit link when the two compete for space. Keep provider
  and tariff identity at the full content width in this layout. Let each price
  label and tabular EUR value wrap together within its own row, including in
  upcoming and retired tariffs. Ordinary Add tariff cancellation returns
  focus to the live Add tariff action, with the Tariffs list region as fallback.
- Tariffs price comparison is a local exception (issue #388). Keep dates with
  the prices they describe, not with the tariff identity. Within seven days of
  a price change, show current and upcoming prices in one two-column table and
  mute upcoming prices that stay the same. Below a 20rem list width, move each
  label above its two amounts. Prices use the full card width; the Actions
  button takes space beside the identity only. Avoid warning or trend colors.
- The tariff editor's version list is a local exception (issue #379). Show one
  full-width row per current or upcoming version, always with the year. Mark the
  open one with the accent tint and a check mark, and keep its dates in primary
  text. Below a 28rem list width, put the dates of every row on a second line.
- Removing upcoming prices is a local exception (issue #380). Place the action below
  the form's buttons, after a divider, as an outlined button in the error foreground,
  and use the same treatment in its confirmation. State the result in one sentence
  and list the continuing prices as labelled values, never as a single amount.

## 5) Interaction and motion
- Hover-only feedback is gated by both `(hover: hover)` and `(pointer: fine)`; touch feedback uses active state rather than sticky hover.
- Every interactive control has a visible `:focus-visible` treatment that is not removed without an equivalent replacement.
- Motion is decorative rather than required to understand state. `prefers-reduced-motion` disables animation and nonessential transitions while preserving static feedback.
- When a temporary form or overlay closes, focus returns to the newly rendered live trigger when continuity requires it. Do not target a stale node, `<body>`, or an unrelated fallback control.

## 6) Tactile matrix behavior
- Matrix layout behavior is explicit at breakpoints and intentional for expected option counts.
- Matrix active/inactive visuals are consistent with baseline token states unless a deviation is documented.
- Tariffs provider selection uses the shared `TactileMatrix` with stable provider IDs, pointer/keyboard selection, and required validation. The tariff editor names the provider as text, because it cannot be changed there.

## 7) Accessibility, status, and semantics
- Inputs/selects have stable label relationships (`label` + `id`).
- Required fields expose visual indicator and semantic required attributes.
- Validation messages are connected via `aria-describedby` where applicable.
- Page and grouped-content headings form a meaningful hierarchy without skipping levels.
- Interactive cards use one native interactive root with a concise, distinguishable accessible name and no nested controls.
- Blocking loading exposes one concise polite status; decorative skeletons are hidden from assistive technology.
- Cached-content refresh, blocking failure, and settled-empty states remain distinguishable and do not announce invented data.
- Metric zero and unavailable states remain distinct: show zero only when supported by loaded data, and explain unavailable values in text.
- Partial measurement coverage is disclosed beside the affected value; do not present a known subtotal as a complete total. Metric-specific calculation rules stay in the owning specification.
- Suppress stale metric values during blocking loading or query failure. Keep these states distinct from loaded-empty data.
- The period selector shows one quiet inclusive date range and progress line with an accessible description on its control group. Desktop places the range beside the selected month or preset label, wrapping it beneath the selection before squeezing 44px controls; mobile keeps it beneath the controls. The visible summary title stays concise while its accessible name retains the selected period, exact dates and progress state. Lifetime metrics remain separately labelled so the selected period does not imply a different scope.
- The sidebar Charging Summary keeps its three equally weighted metrics and puts routine methodology in the existing information popover. Keep data-quality notes beside their values. This is an Analytics-local presentation refinement.
- Numeric alignment uses `tabular-nums` where it materially improves scanning, not as a blanket layout rule.

## 8) Deviation policy (required note in handoff)
- If a change intentionally differs from master, include:
- `what deviates`
- `why this improves UX for this screen`
- `decision`: `local exception` or `promote to master candidate`

The page-action surface is promoted to the master baseline after independent
Tariffs and Sessions adoption. Tariffs retains its provider-matrix usage,
`EntitySlab` navigation, and responsive action-overlay geometry as local
exceptions. Sessions retains chronological grouping and native whole-card
editing as a local exception; it does not inherit Tariffs navigation or actions.

Analytics retains its grouped summary and separately labelled lifetime surface as
a local example. Its 1024px column breakpoint accounts for app-sidebar space;
it is not a shared layout rule. Desktop uses month-first navigation with a month/year
chooser and a secondary Other ranges popover; preset options are hidden by default.
Show month arrows and the month chooser only in Calendar Month mode. Rolling ranges
show their active label without stepping controls; Other ranges can restore the remembered month.
Popovers support keyboard focus, Escape dismissal, outside-interaction dismissal,
and focus return after selection. Keep the complete month/year label readable at
sidebar widths and all controls at least 44px. Mobile uses month-first controls with
an overflow-triggered Analysis period bottom sheet offering Calendar Month and all
four rolling presets. Mark the active option with a checkmark; month arrows and the
month/year sheet are available only in calendar mode. Preserve modal background locking,
focus containment, Escape/backdrop/Cancel dismissal, safe-area padding and focus return.
Use existing slab and typography tokens, keep metric weights consistent, and stack
values when available width is insufficient.

When Analytics content has at least 68rem available, place the period comparison
and Billing providers slabs in a two-column grid (0.9fr / 1.6fr); stack them
below that container width. The lifetime Overall Price slab uses a local
container breakpoint: keep its existing stacked mobile layout, then place the
effective price, billed energy and included spend in a compact row at 48rem of
slab content. Align all three labels above their values, retaining the Overall price information control beside its label and the fixed-cost note below its value. Keep the lifetime scope label outside the slab and use the shared
slab secondary text role for its small labels and notes.

The Billing providers slab is an Analytics-local exception. Show the
selected-period billed kWh beside the distribution label above the proportional
bar. The slab remains visible for short periods and sits
before lifetime Overall Price. Use recorded billing snapshots, not current
provider names; preserve known energy subtotals with measured/total coverage,
label partial totals as known billed energy, explain when no positive known energy
prevents a provider distribution, show unavailable values explicitly, and
distinguish free spend. At bottom-dock widths show up to four named providers
and add Others at five or more. At sidebar widths show up to five named providers
and add Others at six or more. Both layouts keep the bar grouped by the collapsed
list. Directly above the bar, show “Billed energy by provider” for complete coverage or “Known billed
energy by provider” for partial coverage, matching the accessible description.
Map the normalized billing snapshot name to a fixed color independently of
period, rank, other providers, layout and theme. Use the Analytics-local palette:
green `#009E73`, blue `#007AFF`, amber `#E69F00`, purple `#986CC7`,
vermilion `#D55E00`, teal `#007C91`, indigo `#5B5FC7`, olive `#6F7F28`,
and brown `#8F694A`; reserve `#8E8E93` for the synthetic Others aggregate.
These are categorical colors, not global accent tokens. Collisions are allowed:
keep a provider's segment and list indicator the same color, separate adjacent
segments with a 1px surface-colored divider, and retain text labels and values
so color is not the sole cue. Hide the bar for a single group or no positive known
energy. Stack energy beneath the name on mobile; align energy and spend in
separate columns on desktop. Use the shared slab text role for secondary labels.
Billing providers has a local exception for enlarged text (issue #356). Switch
the sidebar columns on the card's own width (34rem inside its padding), not the
viewport. Below it, stack spend and rate under the name and energy. Use the short
sort labels (Most energy, Most spend, Lowest price) at all widths, with the full
wording as accessible names, because a native select cannot wrap its label.

At bottom-dock widths, the full Others row opens the **Other billing providers**
bottom sheet with each member’s observed rate, billed kWh and spend. Keep long lists scrollable
within the sheet, account for safe areas, lock the background, and contain focus
in the sheet. Support dismissal with Close, Escape, or the backdrop. Return
focus to Others on dismissal or to the provider list if the trigger disappears.
At sidebar widths, Others expands its member rows inline. Both controls use
visible keyboard focus and a 44px minimum target. Close the disclosure if the
layout or membership of Others changes.
This Analytics-local treatment supports scanning provider values on narrow screens.

The desktop Analytics period comparison is a local example. Use two compact vertical bars on
a shared zero baseline. Place formatted values above and previous and selected
period labels and inclusive dates below. Use neutral slab styling for the
previous bar and the accent token for the selected bar. The text serves as
the equivalent of the static graphic; the bars do not need focus or tooltips.
Keep comparison deltas in the Summary. Increase the actual plotting track from 72px to 144px only at the existing 68rem side-by-side container breakpoint; keep compact tracks in stacked layouts and preserve proportional bar geometry.

Reuse the native Spending, Energy and Price/kWh radios with equal segments,
44px minimum targets, visible accent focus and arrow-key selection. Fill
available width on mobile and use a 420px desktop cap at ordinary text sizes.
Period comparison has a local exception for enlarged text (issue #355).
Stack the three equal targets when the selector is narrower than 15rem.
On desktop, allow the cap to grow to 15rem when that exceeds 420px (480px
at 200% root text), so the labels can stay on one row when space permits.
Respect reduced motion and use shared typography and slab tokens. Keep the
values and exact ranges readable when dates wrap. Show an in-progress label
where applicable. Distinguish no sessions, valid zero, and unavailable values;
disclose measured and total sessions beside a known energy subtotal. Test
both themes and narrow widths, including clearance above the fixed dock.


On bottom-dock layouts, the Charging Summary footer includes an initially
collapsed Compare periods disclosure beside the session count. Keep the
current Summary values, valid deltas, a concise comparison caption, and inline
data-quality warnings visible when collapsed. Reveal exact previous values and
both date ranges inside the comparison. Place the existing methodology sheet
action below the chart and keep it available when values cannot be plotted.
Use the same metrics and coverage language with horizontal tracks, Previous
before Selected, on a shared zero baseline and scale. Initialize mobile to
Price/kWh to match its price-first Summary, and keep the desktop Spending
default. This mobile presentation is an Analytics-local exception.

Issue #300 extends the Analytics-local Billing providers exception with an
Observed session rate column. Keep desktop numeric columns aligned across
named, Others and expanded member rows. Indent member names only, keep recorded
spending prominent, and make rates readable with tabular numerals. Use the
heading information action and its desktop popover or mobile sheet to explain
the recorded-spend/billed-energy formula, base fee rules, retrospective
scope, and incomplete-coverage unavailability. Keep active data-quality warnings
and measured/total coverage directly visible. Distinguish a valid free rate
from an unavailable rate and expose the coverage reason accessibly.

Use a labelled native Sort providers selector in the header with responsive
wrapping, a 44px target, and visible focus. Default to energy descending and
offer spend descending and price including the base fee ascending, with unavailable values
last and normalized-name ties. Preserve energy-based named and hidden membership,
sort within each set, and pin Others last. When Others exists, explain the
grouping beside the selector on desktop. Match the collapsed bar order to the
list. Changing sort alone must not dismiss Others or alter stable colors.

Issue #309 refines the bottom-dock hierarchy as an Analytics-local exception.
Lead with the observed session rate above secondary session spend. Keep billed
energy beneath the provider name, and use the same hierarchy for named rows,
collapsed Others, and sheet members. This lets mobile readers trace the Charging
Summary’s average session price to recorded provider rates. The sidebar retains
its spending emphasis and numeric columns. Both layouts use the same observed
rate formula, validity rules, recorded provider identities, colors, grouping,
and sort directions.

On mobile the native sort fits beside the heading and information action when
space permits, with a 44px minimum target and natural wrapping. This keeps the
distribution and first rows closer to the heading in the bottom-dock layout.
When Others exists, show a short cue about energy-selected providers and the
remaining group. The mobile information sheet explains that sorting reorders the
same groups. Keep active validity warnings and measurement coverage in the slab.

Issue #407 adds a second price as an Analytics-local exception. For a provider
with a base fee, show the price including that fee on a smaller secondary line
directly below the observed session rate, which stays the leading price. Put the
label “incl. base fee” after the value, and let value and label wrap as whole
chunks instead of widening the column. On mobile, keep a small gap before session
spend, because spend does not include the fee. On desktop both prices share the
Observed session rate column, and rows with two prices align on the first text
baseline. Named rows, Others and its members follow the same pattern. Rows
without a base fee do not change. When the second price is unavailable, say so in
the row and name the provider and the reason beside the other data warnings, so
that a reason for a member of Others is visible without opening it. List the fee
amounts in the information text, not in the rows.

### Driving in Analytics

Issue #478 is an Analytics-local exception. Driving comes immediately after
the period selector. Lead with driving cost including base fees. Place
consumption alongside it on wide screens and below it on mobile, with an
accessible label. Use neutral signed changes only for comparable metrics.
Keep the measured distance and actual dates visible below a divider. Reflow
the values, units and changes as text grows. Keep the existing Summary,
period comparison, Billing providers and Lifetime in their usual order.

Keep the information button available in every state. Explain the need to
log every charge in the existing popover or sheet. Show missing data reasons
in the card and preserve consumption if only the fee is unavailable. Separate
known suspect odometers from unresolved conflicts and label previous-period
warnings. List a conflict across both periods only once. Each action needs a
44px target and visible keyboard focus and takes the driver to that specific
session card.

### Charging session entry

Issue #408 keeps the native Provider and Plan fields visible on the Sessions
form. New Charging Plan sessions show up to four Recent providers buttons
directly above Provider when local history and the selected date support them.
Use secondary buttons with a 44px minimum target and visible keyboard focus.
Wrap long provider names and move the buttons onto fewer columns when their
labels need more room. Keep focus on the activating control and announce the
applied tariff, priced rate, or choice still needed after applying a shortcut or
changing the date.

Keep kWh Billed, Odometer, Start SoC, and End SoC in the main field order. Place a
previous odometer value and any polite, non-blocking warning directly below Odometer.
Use the slab secondary foreground for history and the warning foreground for
advice, with the compared value and its date in the warning text. Show order and
distance warnings together, one line each, and name a value only once. When a save
would store a value whose warning has not been shown yet, hold that save once:
keep the form open, focus Odometer, and say that saving again keeps the value.
The next save stores it. This one-time hold is part of the Sessions local
exception.

More details is a full-width inline disclosure before Save Session. Its label
identifies kWh Added and Notes. Start closed for empty drafts and open when
either field already has a value. Keep drafts when the section closes. Reveal
a hidden invalid field before normal validation focus and scroll it clear of
the header and mobile dock. Check the shortcuts and disclosure in both themes
at 200% text and preserve 44px targets for the affected inputs. Session entry
is a local exception that caps slab padding as text grows and stacks the
pricing matrices when their own width falls below 11rem.

### Lifetime Overall Price on mobile

Issue #310 is an Analytics-local exception. In bottom-dock mode, a ready
Lifetime result leads with Overall price and places Billed energy and Included
spend in a two-column row that can reflow as space or text size requires.
Sidebar mode keeps the existing container-based three-metric arrangement.
The external Lifetime scope label and the visible fixed-cost explanation
distinguish the effective rate from selected-period session pricing. The
presentation uses the existing calculation, data and tariff rules.
