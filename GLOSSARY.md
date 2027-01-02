# EV Analytics

EV Analytics records charging sessions and the prices that apply to them, so one driver can understand what charging costs.

## Language

### Tariffs

**Tariff**:
A provider's named charging plan. It remains the same tariff when its prices change.
_Avoid_: Logical tariff, profile

**Tariff version**:
One set of prices and fees that a tariff has for one continuous period.
_Avoid_: Scheduled tariff, successor, update

**Tariff timeline**:
All versions of one tariff in date order. Versions never overlap; a gap is a period when the tariff did not apply.
_Avoid_: Logical timeline, version history

**Base fee**:
The amount a tariff charges per month, regardless of energy used.
_Avoid_: Subscription fee, fixed cost

**Paid tariff switch**:
Adding a tariff with a base fee and ending the one overlapping paid version of another tariff from the same provider on the day before the new tariff starts. The driver confirms the change. Later prices stay unchanged, and earlier prices do not automatically resume.

**Current prices**:
The tariff version that applies today.
_Avoid_: Current tariff, baseline

**Upcoming prices**:
A tariff version that starts after today.
_Avoid_: Scheduled tariff, scheduled update, next update

**Price change**:
The start of a tariff version whose prices or fees differ from those of the version directly before it. A missing price counts the same whether it is stored as null or omitted.

**Promotion**:
A temporary price change entered together with the prices that follow it. Once entered, it is two ordinary tariff versions with no special status.
_Avoid_: Promo version, restoration

**Remove**:
To take out one set of upcoming prices. Earlier prices that they directly follow continue in their place; the tariff keeps its other versions.
_Avoid_: Cancel, delete prices

**Retire**:
To end a tariff after today and drop its upcoming prices. Its history stays visible. You can still enter or edit sessions for dates when it applied. To use it for later dates, add it anew.
_Avoid_: Cancel, archive, deactivate

**Delete**:
To remove a tariff with all its versions, including past ones. Recorded charging sessions keep their prices.
_Avoid_: Remove tariff

**Tariff selection**:
The tariff version used with a provider from a given date until the next selection. It is derived from charging sessions and is not a record of a subscription.
_Avoid_: Plan selection, active plan, subscription

**Charging rate**:
One of the four combinations of domestic or roaming with AC or DC that a tariff version can price. A rate without a price is unavailable; a rate priced at zero is free.

**Receipt**:
The prices, fees and total recorded with a charging session. Later tariff changes do not alter it.

### Analytics

**Observed session rate**:
Recorded session spend divided by billed energy, without base fees.
_Avoid_: Provider price, tariff price

**Price incl. base fee**:
Recorded session spend plus the base fees counted for the period, divided by billed energy.
_Avoid_: Effective price, total price

**Reading**:
A charging session with both an odometer value and the battery state of charge (SoC) at the start of charging.

**Driving cost**:
The cost of driving 100 km between two readings, including the cost of the change in battery level and the applicable base fees.

**Consumption**:
Billed energy used per 100 km between two readings, adjusted for the change in battery level. It includes charging losses.

### Access

**Offline access**:
Using the app after the sign-in has expired and cannot be checked, for example without reception. It is based on an earlier sign-in on this phone, lasts up to 30 days after the last successful server check and shows limited history.
_Avoid_: Offline mode, offline login
