# Analytics

[Architecture overview](../architecture.md)

The period summary reads the owner's [local receipts](sessions.md) through
[useMonthlySessionSpend](../../src/features/analytics/hooks/useMonthlySessionSpend.ts).
A pending local edit can change the figures before upload. Session prices
come from stored totals. Fee calculations also consult [tariff history](tariffs.md).

## Which price includes the base fee?

| Result | Scope | Base fees | Missing billed energy |
| --- | --- | --- | --- |
| [Driving](#driving) | Between readings in each period | Measured days, rounded per provider | Both metrics unavailable |
| [Summary](#summary) and [chart](#period-comparison-chart) | Selected and previous periods | Excluded | Show known energy, withhold average price |
| [Billing providers](#billing-providers) | Selected period by saved billing name | Excluded from observed rate and spend | Show known energy, withhold affected rate |
| [Price incl. base fee](#provider-base-fees) | Selected period | Round once per provider | Requires the observed rate |
| [Lifetime Overall Price](#lifetime-overall-price) | All active sessions | Round once across qualifying fees | Entire price unavailable |

For example, one 20 kWh receipt costing €8 gives an observed price of
€0,40/kWh. With a qualifying €4 fee for the whole month, the provider's
fee-inclusive price is €0,60/kWh. Summary spend stays at €8.

## Period boundaries

[createAnalyticsPeriod](../../src/features/analytics/model/analyticsPeriods.ts)
uses local calendar arithmetic across daylight-saving changes. The start
is inclusive and the end is exclusive. The current month and every rolling
range end at tomorrow's local midnight, so they include all of today.

| Selection | Start |
| --- | --- |
| Calendar Month | First day of the month. Completed months end at the next month's start. |
| 7 Days or 30 Days | Six or 29 calendar days before today, respectively |
| 3 Months or Year | Three or twelve months before the exclusive end, clamped to the destination month's last day |

The page starts on the current month, labelled “Month to date”. Month navigation
allows earlier months and disables future ones. Rolling ranges follow today.
Switching back restores the remembered month. Local midnight refreshes the
boundaries without changing the selection.

## Driving

[Driving](../../src/features/analytics/components/DrivingSlab.tsx) leads
Analytics immediately after the period selector. It reports driving cost
including base fees and consumption per 100 km. It shows the distance and
actual reading dates because only part of the selected period may be
measurable. Every charge must be recorded, including home and free charging.
The app cannot detect missing charges.

[createDrivingCalculator](../../src/features/analytics/model/driving.ts)
prepares the signed-in driver's active local receipts once. It uses the same
period boundaries, local data and tariff history as Billing providers, then
runs separately for the selected and [previous](#previous-period-comparison)
windows. A local save can change either result before upload. A change is the
signed difference of the two unrounded values, shown only when that metric
is available in both windows. A session read failure suppresses stale results.

### Driving trends

[Driving trends](../../src/features/analytics/components/DrivingTrends.tsx)
sits between Billing providers and Lifetime. The page clock anchors the
window to eleven complete local months and the current month through today.
Each month uses the same prepared Driving calculator and tariff history.
Calibration and odometer checks still use the full local history.

Both plots share a month selection independent of the reporting period.
Select a month in either plot, use the arrow keys or step with the buttons.
At either end, the unavailable arrow retains keyboard focus and ignores
further activation. Values sit above the plots on mobile. With the sidebar,
they move to the left when the card has at least 40rem of content width,
so enlarged text can still stack.
A missing month keeps its position and breaks the line. A missing fee breaks
only the cost line. The selected month explains the gap, and a table provides
text equivalents for all twelve months to screen readers. Suspect or
conflicting readings in the selected month link to the affected sessions.

### Finding the measured interval

A reading needs both an odometer and a start SoC. Sort by local calendar
day, then odometer. The first and last eligible readings **inside the window**
must be at least 500 km apart. A day with any missing or discarded odometer
cannot supply an endpoint. Sessions with the same odometer on the same day
have no known order, so none of them can be an endpoint. Another reading on
that day still can, because the tied sessions are all on one side of it. Ties
inside the interval count in full. A missing start SoC alone does not prevent
ordering a session by its odometer.

[Odometer checks](../../src/features/analytics/model/drivingOdometers.ts)
use all active odometer values, even outside the window or without SoC. Values
must never decrease across days. Within a day they may span up to 1.500 km.
From the last value of one day to the first of the next recorded day, allow
1.500 km per calendar day. The two limits are separate, so a long trip over
several days does not look like an error. Driving uses local days throughout,
including for historical receipts with times. The
[entry warning](sessions.md#session-entry-assistance) uses the entered UTC
day. It compares with the farthest value on the nearest day, so it can still
question a plausible stop on the day after a long drive.

When the history conflicts, find the largest consistent sets of odometer
values. For each day the retained values form a contiguous range in odometer
order. Checking the order and gap between adjacent ranges is sufficient.
Count the longest compatible sequences forward and backward to distinguish
values omitted in every solution from ones omitted in only some solutions.
Report the former as suspect without removing their receipts. The latter
make the affected window ambiguous. A tie elsewhere in the history does
not invalidate a window on which every solution agrees. If a value inside the
window contradicts an unresolved one outside it, name both, because either can
be wrong. The card lists such a conflict once, even if it also affects the
previous period. The warning opens Sessions and focuses the corresponding
editable card.

### Calculating the two values

1. Include the first reading's charge and every intervening charge. Exclude
   the final reading's charge, which is for later driving. Sum stored integer
   cents and billed energy at the session form's four-decimal precision.
   Free charges contribute energy and zero cents. Missing or invalid billed
   energy or spend withholds both values.
2. Across all active history, take the median of billed kWh divided by SoC
   gain for sessions that gained at least 30 percentage points. At least
   five valid samples are required. The median of an even count is the mean
   of the middle two rates. This rate includes charging losses.
3. Multiply the first start SoC minus the last start SoC by the median.
   Add this signed energy correction to billed kWh. A fuller battery at the
   end reduces consumption. A corrected total of zero or less is unavailable.
   The battery then gained at least as much as was charged, which usually
   points to a missing charge or a wrong start SoC.
   Price only the correction at total included spend divided by total
   included billed kWh, then add it to the recorded spend.
4. Add [base fees](#provider-base-fees) for the actual days from the first
   through the last reading, including **both** dates, even for one day or
   a month in progress. All qualifying providers in touched months count,
   even if the only qualifying receipt was outside the measured interval.
   Round once per provider. Unavailable fees withhold only driving cost.
5. Multiply corrected energy and fee-inclusive cost by 100 and divide each
   by the measured distance. For example, 190 kWh and 76,00 € over 1.000 km,
   with a drop from 60% to 40%, 0,75 kWh per point and no fees, give
   20,5 kWh and 8,20 € per 100 km. Reversing the battery levels gives
   17,5 kWh and 7,00 € per 100 km.

## Summary

- Soft-deleted sessions are excluded. The session query filters them, and the aggregation defensively excludes them again.
- Selected-period session spend is the sum of each included session's snapshotted `total_cost`, which is already stored in integer cents. The aggregation does not independently add monthly plan fees or recalculate historical prices from current plans.
- Billed energy uses `kwh_billed`, meaning energy reported by the charging provider. It is not interchangeable with optional `kwh_added`, which represents energy added to the battery.
- Only finite, positive billed-energy values contribute to the energy total. If no included session has a valid billed value, billed energy is unavailable (`null`), not zero. The result records how many sessions supplied valid billed energy so partial coverage can be disclosed.
- Costs must be finite, nonnegative integer cents; an invalid recorded cost makes spending and average price unavailable. Average session price divides total stored session spending by billed energy only with complete valid cost and energy coverage, rounding only for display. Free sessions can produce a valid zero price.
- A loaded empty period shows zero spend and session count, with unavailable energy and average price. Loading and session-query errors suppress metric values and have distinct states. Reactive local edits, including unsynchronized writes, update the selected period summary.

## Previous-period comparison

The previous window is derived from the resolved selected period. It covers the same
number of local calendar days. Rolling ranges and completed calendar months use
the adjacent preceding window. Month to date normally starts its comparison on the
first day of the previous month. If that month is too short, the comparison extends
backward from its end to match the selected day count. The summary explains this extension when it occurs.
Comparable metrics show neutral absolute changes. Desktop shows the
previous dates and values alongside the changes. Mobile
shows changes first and reveals both periods through **Compare periods**.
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

Desktop opens on Spending. Mobile starts with the comparison collapsed
inside **Charging summary** and defaults to Price/kWh when expanded.
Each layout retains its metric across range changes. Switching between Spending, Energy and Price/kWh keeps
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

### Sorting and grouping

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

### Provider base fees

A provider with a base fee in the selected period also shows a second price,
labelled “incl. base fee”, below the observed session rate. The calculation is
`(session spend + base fees) / billed kWh`.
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
  a tariff fee. A plan session qualifies its tariff in that local
  calendar month.
- [Scoped plan history](../../src/features/charging-plans/services/planService.ts) retains referenced timelines, including soft-deleted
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

## Page layout and period controls

The period selector comes first, followed by Driving and the charging figures.
The separately labelled lifetime price comes last. The final card clears the fixed navigation dock.

| Layout | Summary and comparison |
| --- | --- |
| Desktop sidebar | **Summary** precedes the comparison chart and Billing providers. At 68rem of available width the chart and providers sit side by side and the chart track grows from 72px to 144px. |
| Mobile bottom dock | **Charging summary** leads with average session price. The [comparison](#period-comparison-chart) opens within that card. Billing providers follows it. |

- **Desktop** uses previous and next month buttons, a month/year chooser and
  an Other ranges popup with the four presets. Rolling mode shows the range
  and Other ranges, which can restore Calendar Month.
- **Mobile** uses month arrows, a month/year bottom sheet and an overflow
  button for the modal Analysis period sheet. The sheet marks the active
  option among Calendar Month and the four presets, traps focus, blocks
  background interaction and restores focus on dismissal. Rolling mode keeps
  just the range and overflow button.

The selector shows one inclusive date range and marks periods containing
today as in progress. This description is accessible from the controls.
On desktop it sits beside the selection and wraps before controls shrink
below 44px. On mobile it sits underneath. In both layouts the summary heading’s
accessible name includes the selected period, inclusive dates and progress.

Lifetime Overall Price is independently labelled and uses the shared slab
secondary text role for its labels and explanatory notes. The slab keeps its
existing stacked presentation on narrow containers; at 48rem of slab content,
the effective price, billed energy and included spend share one compact row with each label above its value. The Overall price information control stays beside its label, and its fixed-cost explanation stays below its value.
The breakpoint follows the slab's available width rather than the viewport.

For seeded mock-mode analytics scenarios, see [Mock development in the
infrastructure runbook](../infrastructure-runbook.md#mock-development).

## Code and tests

- [Driving calculations](../../src/features/analytics/model/driving.test.ts) · [Local updates](../../src/features/analytics/hooks/useMonthlySessionSpend.integration.test.tsx) · [Analytics layout and messages](../../src/features/analytics/components/AnalyticsPage.test.tsx) · [Session navigation](../../src/app/App.mobile-action-dock.test.tsx)
- [Desktop and mobile summary](../../src/features/analytics/components/MonthlySessionSpendSlab.tsx) · [comparison and layout tests](../../src/features/analytics/components/MonthlySessionSpendSlab.test.tsx)
- [Period boundaries](../../src/features/analytics/model/analyticsPeriods.ts) · [tests](../../src/features/analytics/model/analyticsPeriods.test.ts)
- [Summary](../../src/features/analytics/model/monthlySessionSpend.ts) · [tests](../../src/features/analytics/model/monthlySessionSpend.test.ts)
- [Provider grouping and rates](../../src/features/analytics/model/billingProviderBreakdown.ts) · [tests](../../src/features/analytics/model/billingProviderBreakdown.test.ts)
- [Provider fees](../../src/features/analytics/model/providerBaseFees.ts) · [tests](../../src/features/analytics/model/providerBaseFees.test.ts)
- [Lifetime price](../../src/features/analytics/model/overallChargingPrice.ts) · [tests](../../src/features/analytics/model/overallChargingPrice.test.ts)
