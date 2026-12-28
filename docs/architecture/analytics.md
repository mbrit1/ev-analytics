# Analytics

[Architecture overview](../architecture.md)

The current Analytics slice is calculated in the browser from local charging sessions. [`useMonthlySessionSpend`](../../src/features/analytics/hooks/useMonthlySessionSpend.ts) consumes `useSessions`, and [`calculateMonthlySessionSpend`](../../src/features/analytics/model/monthlySessionSpend.ts) performs the aggregation.

The page uses a vertical layout on mobile and a wide layout on desktop: the Analytics period selector, one summary slab (Session spend, Billed energy, Average session price) with integrated previous-period changes, then the comparison chart and Billing providers slab side by side when the available content width reaches 68rem, and finally the separately labelled lifetime Overall Price. The chart and providers stack below that width. The comparison plotting track grows from 72px to 144px only in the side-by-side layout, retaining proportional bars on a shared zero baseline. Summary values stack on narrow screens. The initial selection is the current calendar month. Desktop makes the selected month primary, with previous/next controls and a month-label button opening a month/year chooser. A compact Other ranges control reveals trailing 7 Days, 30 Days, 3 Months, and Year choices only when opened. In desktop rolling-range mode, only the active range label and Other ranges control remain; month navigation is hidden, and the popup can restore the remembered Calendar Month. Rolling ranges stay relative to today, with no historical block navigation. Mobile uses compact month-first controls with month arrows, a tappable month label opening a month/year bottom sheet, and an overflow control opening the modal Analysis period sheet. The sheet offers Calendar Month and all four presets, marks the active choice, traps focus and background interaction, and restores trigger focus on dismissal. Mobile rolling mode shows only its active range label and overflow control. Existing app-shell dock clearance allows the final Analytics card to scroll completely above the fixed navigation. The selector owns one quiet inclusive date-range and progress line, with an accessible description on the controls. Desktop places this range beside the selected month or preset label and wraps it below the selection before squeezing 44px controls; mobile keeps the range beneath the controls. The summary is visibly headed “Summary”; its accessible name retains the selected month or preset, exact inclusive dates, and progress state.

The rules are intentionally narrow:

- [`createAnalyticsPeriod`](../../src/features/analytics/model/analyticsPeriods.ts) is the shared definition passed to both the local aggregation hook and summary presentation. A selected month uses local-midnight boundaries; a current month ends at tomorrow's local midnight, including all of today and excluding future calendar days, while completed months cover the full month. Every trailing preset ends at tomorrow's local midnight exclusively. 7 Days starts six local calendar days before today; 30 Days starts twenty-nine days before today; 3 Months and Year subtract three and twelve calendar months from the exclusive end, with destination month-end clamping. These operations use local calendar arithmetic across daylight-saving changes, not fixed elapsed durations.
- The selector displays the actual inclusive date range and marks ranges containing today as in progress. The current calendar month is labelled “Month to date.” The summary heading's accessible name retains this scope while the visible slab stays focused on its metrics. Calendar-month mode starts on the current month, permits earlier months, and disables future navigation. Switching to a preset retains the last calendar month; midnight refreshes time-dependent boundaries without changing the selected mode or month. Year means a trailing twelve calendar months, not year to date.
- Soft-deleted sessions are excluded. The session query filters them, and the aggregation defensively excludes them again.
- Selected-period session spend is the sum of each included session's snapshotted `total_cost`, which is already stored in integer cents. The aggregation does not independently add monthly plan fees or recalculate historical prices from current plans.
- Billed energy uses `kwh_billed`, meaning energy reported by the charging provider. It is not interchangeable with optional `kwh_added`, which represents energy added to the battery.
- Only finite, positive billed-energy values contribute to the energy total. If no included session has a valid billed value, billed energy is unavailable (`null`), not zero. The result records how many sessions supplied valid billed energy so partial coverage can be disclosed.
- Costs must be finite, nonnegative integer cents; an invalid recorded cost makes spending and average price unavailable. Average session price divides total stored session spending by billed energy only with complete valid cost and energy coverage, rounding only for display. Free sessions can produce a valid zero price.
- A loaded empty period shows zero spend and session count, with unavailable energy and average price. Loading and session-query errors suppress metric values and have distinct states. Reactive local edits, including unsynchronized writes, update the selected period summary.
- The page refreshes time-dependent ranges at local midnight. Lifetime Overall Price retains its existing calculation and remains independent of the selected summary period.

## Previous-period comparison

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

## Period comparison chart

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

## Billing providers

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
[`addProviderBaseFees`](../../src/features/analytics/model/providerBaseFees.ts)
adds the fees to the rows, using the fee rules it shares with Overall Price
([ADR 008](../adr/008-overall-price-fixed-cost-authority.md)):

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

## Lifetime Overall Price

Lifetime Overall Price is independently labelled and uses the shared slab
secondary text role for its labels and explanatory notes. The slab keeps its
existing stacked presentation on narrow containers; at 48rem of slab content,
the effective price, billed energy and included spend share one compact row with each label above its value. The Overall price information control stays beside its label, and its fixed-cost explanation stays below its value.
The breakpoint follows the slab's available width rather than the viewport.

[`useOverallChargingPrice`](../../src/features/analytics/hooks/useOverallChargingPrice.ts)
combines the same live local session stream with the scoped charging-plan
history needed for fixed costs. It is lifetime-scoped rather than driven by the
month selector, remains available offline, and follows the split authority in
[ADR 008](../adr/008-overall-price-fixed-cost-authority.md).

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
infrastructure runbook](../infrastructure-runbook.md#mock-development).
