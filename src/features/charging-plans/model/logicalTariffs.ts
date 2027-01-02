import type { ChargingPlan } from './types'

export type LogicalTariffHistoryLabel = 'Current' | 'Scheduled' | 'Past'

export const PREVIEW_THRESHOLD_DAYS = 7

/** One price or fee before and after a price change; null means unavailable. */
export interface TariffPriceComparisonRow {
  label: 'Domestic AC' | 'Domestic DC' | 'Roaming AC' | 'Roaming DC' | 'Monthly Base Fee' | 'Session Fee'
  currentCents: number | null
  upcomingCents: number | null
}

export type LogicalTariffUpcomingVisibility =
  | { kind: 'none' }
  | {
      kind: 'preview'
      effectiveDate: string
      /** Dates the prices on show, such as `Until 27 Dec`. */
      currentLabel: string
      /** Dates the prices that follow, such as `From 28 Dec`. */
      upcomingLabel: string
      rows: TariffPriceComparisonRow[]
    }

export interface LogicalTariffHistoryRow {
  plan: ChargingPlan
  labels: LogicalTariffHistoryLabel[]
  startDate: string
  endDateInclusive: string | null
}

export type LogicalTariffLifecycleKind = 'current' | 'scheduled' | 'ending_today' | 'retired'

/** Derived availability and final-history data for one logical tariff. */
export interface LogicalTariffLifecycle {
  kind: LogicalTariffLifecycleKind
  finalEffectiveVersion: ChargingPlan | null
  finalActiveDate: string | null
}

/** All versions of one tariff with what the tariff screen derives from them. */
export interface LogicalTariff {
  key: string
  providerId: string
  name: string
  /** Complete stored history for snapshots, renaming and deletion. */
  versions: ChargingPlan[]
  /** Only versions that actually supply prices, in date order. */
  priceVersions: ChargingPlan[]
  currentVersion: ChargingPlan | null
  nextVersion: ChargingPlan | null
  lifecycle: LogicalTariffLifecycle
  /** The version whose prices the card lists; null when it lists none. */
  shownVersion: ChargingPlan | null
  /** Card copy for the known dates that the price comparison does not state. */
  dateLabels: string[]
  /** Whether the tariff ends today with nothing following directly. */
  endsToday: boolean
  upcomingVisibility: LogicalTariffUpcomingVisibility
  history: LogicalTariffHistoryRow[]
}

type ChargingPlanDateValue = Date | string | null | undefined

const coerceChargingPlanDate = (
  value: ChargingPlanDateValue,
  fieldName: string,
): Date | null => {
  if (value == null) {
    return null
  }

  if (value instanceof Date) {
    return value
  }

  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid charging plan ${fieldName}: ${value}`)
  }

  return parsed
}

export const hydrateChargingPlanDates = (plan: ChargingPlan): ChargingPlan => ({
  ...plan,
  valid_from: coerceChargingPlanDate(plan.valid_from as ChargingPlanDateValue, 'valid_from')!,
  valid_to: coerceChargingPlanDate(plan.valid_to as ChargingPlanDateValue, 'valid_to'),
  created_at: coerceChargingPlanDate(plan.created_at as ChargingPlanDateValue, 'created_at')!,
  updated_at: coerceChargingPlanDate(plan.updated_at as ChargingPlanDateValue, 'updated_at')!,
  deleted_at: coerceChargingPlanDate(plan.deleted_at as ChargingPlanDateValue, 'deleted_at') ?? undefined,
})

/** A stored empty period belongs in the snapshot but supplies no prices or fees. */
export function hasPricePeriod(version: Pick<ChargingPlan, 'valid_from' | 'valid_to'>): boolean {
  return version.valid_to == null || version.valid_from.getTime() !== version.valid_to.getTime()
}

export const normalizeTariffName = (name: string): string => (name ?? '').trim().toLowerCase()

export const getLogicalTariffKey = (plan: Pick<ChargingPlan, 'provider_id' | 'name'>): string =>
  `${plan.provider_id}::${normalizeTariffName(plan.name)}`

export const addUtcDays = (date: Date, days: number): Date => {
  const next = new Date(date.getTime())
  next.setUTCDate(next.getUTCDate() + days)
  return next
}

export const formatUtcDate = (date: Date): string => {
  const year = date.getUTCFullYear()
  const month = `${date.getUTCMonth() + 1}`.padStart(2, '0')
  const day = `${date.getUTCDate()}`.padStart(2, '0')
  return `${year}-${month}-${day}`
}

export const parseUtcDateInput = (value: string): Date => new Date(`${value}T00:00:00.000Z`)

const trimTariffName = (name: string): string => (name ?? '').trim()

/** Returns the versions in date order without changing the input. */
export const sortPlansByStartDate = (plans: readonly ChargingPlan[]): ChargingPlan[] =>
  [...plans].sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime())

const isDeleted = (plan: ChargingPlan): boolean => Boolean(plan.deleted_at)

const getTemporalLabel = (plan: ChargingPlan, today: Date): LogicalTariffHistoryLabel => {
  if (plan.valid_from.getTime() > today.getTime()) {
    return 'Scheduled'
  }

  if (!plan.valid_to || today.getTime() < plan.valid_to.getTime()) {
    return 'Current'
  }

  return 'Past'
}

const FULL_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
})

const SHORT_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
})

const PRICE_PREVIEW_FIELDS = [
  ['ac_price_per_kwh', 'Domestic AC'],
  ['dc_price_per_kwh', 'Domestic DC'],
  ['roaming_ac_price_per_kwh', 'Roaming AC'],
  ['roaming_dc_price_per_kwh', 'Roaming DC'],
  ['monthly_base_fee', 'Monthly Base Fee'],
  ['session_fee', 'Session Fee'],
] as const

/** The UTC calendar boundary used for tariff eligibility. */
export const startOfUtcDay = (date: Date): Date =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))

const getDaysUntilChange = (effectiveDate: Date, today: Date): number => {
  const msPerDay = 1000 * 60 * 60 * 24

  return Math.ceil(
    (startOfUtcDay(effectiveDate).getTime() - startOfUtcDay(today).getTime()) / msPerDay,
  )
}

/** Formats a UTC calendar day for user-facing tariff copy, such as `01 Jan 2027`. */
export const formatLongDisplayDate = (date: Date): string => FULL_DATE_FORMATTER.format(date)

// The year is left out only for dates in the preview window, where it is unambiguous.
const formatShortDisplayDate = (date: Date): string => SHORT_DATE_FORMATTER.format(date)

const isWithinPreviewWindow = (effectiveDate: Date, today: Date): boolean => {
  const daysUntilChange = getDaysUntilChange(effectiveDate, today)

  // Upcoming prices start after today; anything effective by now is not upcoming.
  return daysUntilChange > 0 && daysUntilChange <= PREVIEW_THRESHOLD_DAYS
}

const buildPriceComparison = (
  currentVersion: ChargingPlan,
  upcomingVersion: ChargingPlan,
): TariffPriceComparisonRow[] =>
  PRICE_PREVIEW_FIELDS.map(([field, label]) => ({
    label,
    // Synced rows can hold null where local rows omit a price; both mean unavailable.
    currentCents: currentVersion[field] ?? null,
    upcomingCents: upcomingVersion[field] ?? null,
  }))

const isChangedPrice = ({ currentCents, upcomingCents }: TariffPriceComparisonRow): boolean =>
  currentCents !== upcomingCents

const hasSamePrices = (left: ChargingPlan, right: ChargingPlan): boolean =>
  !buildPriceComparison(left, right).some(isChangedPrice)

// As in the plain price list, a fee that stays at zero is not worth a row.
const isListedComparisonRow = (row: TariffPriceComparisonRow): boolean => {
  const isFee = row.label === 'Monthly Base Fee' || row.label === 'Session Fee'

  return isChangedPrice(row) || (isFee ? (row.currentCents ?? 0) > 0 : row.currentCents != null)
}

const followsDirectly = (earlier: ChargingPlan, later: ChargingPlan): boolean =>
  earlier.valid_to?.getTime() === later.valid_from.getTime()

// Matches by ID because the effective version is a hydrated copy of its list entry.
const getLaterVersions = (versions: ChargingPlan[], version: ChargingPlan): ChargingPlan[] =>
  versions.slice(versions.findIndex((other) => other.id === version.id) + 1)

/**
 * Finds the last version of the run that starts with `first`: the versions that
 * follow each other directly with the same prices and fees.
 */
const findLastOfPriceRun = (versions: ChargingPlan[], first: ChargingPlan): ChargingPlan => {
  let last = first

  for (const version of getLaterVersions(versions, first)) {
    if (!followsDirectly(last, version) || !hasSamePrices(last, version)) {
      break
    }

    last = version
  }

  return last
}

/** Compares the prices of two versions, leaving out what neither has and fees that both waive. */
export const listComparedPrices = (current: ChargingPlan, upcoming: ChargingPlan): TariffPriceComparisonRow[] =>
  buildPriceComparison(current, upcoming).filter(isListedComparisonRow)

const getUpcomingVisibility = (
  datedVersion: ChargingPlan | null,
  lastOfRun: ChargingPlan | null,
  versionAfterRun: ChargingPlan | null,
  today: Date,
): LogicalTariffUpcomingVisibility => {
  if (
    !datedVersion || !lastOfRun || !versionAfterRun
    || !isWithinPreviewWindow(versionAfterRun.valid_from, today)
    || hasSamePrices(datedVersion, versionAfterRun)
  ) {
    return { kind: 'none' }
  }

  return {
    kind: 'preview',
    effectiveDate: formatUtcDate(versionAfterRun.valid_from),
    // Overlapping stored versions can leave the prices on show without an end.
    currentLabel: lastOfRun.valid_to
      ? `Until ${formatShortDisplayDate(addUtcDays(lastOfRun.valid_to, -1))}`
      : 'Before',
    upcomingLabel: `From ${formatShortDisplayDate(versionAfterRun.valid_from)}`,
    rows: listComparedPrices(datedVersion, versionAfterRun),
  }
}

/** Names the days without prices between a run and the version after it. */
const getPauseLabel = (lastOfRun: ChargingPlan, versionAfterRun: ChargingPlan): string | null => {
  const firstDay = lastOfRun.valid_to
  if (!firstDay || firstDay.getTime() >= versionAfterRun.valid_from.getTime()) {
    return null
  }

  const lastDay = addUtcDays(versionAfterRun.valid_from, -1)
  if (firstDay.getTime() === lastDay.getTime()) {
    return `Not available ${formatShortDisplayDate(lastDay)}`
  }

  // A gap in the preview window is under a week, so equal months mean one month.
  const start = formatShortDisplayDate(firstDay)
  const firstPart = firstDay.getUTCMonth() === lastDay.getUTCMonth() ? start.slice(0, 2) : start

  return `Not available ${firstPart} – ${formatShortDisplayDate(lastDay)}`
}

const getRunEndLabel = (
  versions: ChargingPlan[],
  lastOfRun: ChargingPlan,
  endsToday: boolean,
): string | null => {
  const end = lastOfRun.valid_to
  if (!end) {
    return null
  }

  const lastDay = addUtcDays(end, -1)

  if (versions.some((version) => followsDirectly(lastOfRun, version))) {
    return `Prices until ${formatLongDisplayDate(lastDay)}`
  }

  return endsToday ? 'Ends today' : `Ends ${formatLongDisplayDate(lastDay)}`
}

export const resolveEffectivePlanForDate = (versions: ChargingPlan[], at: Date): ChargingPlan | null => {
  const sorted = sortPlansByStartDate(
    versions
      .map(hydrateChargingPlanDates)
      .filter((plan) => !isDeleted(plan)),
  )

  return (
    sorted.find((plan) => (
      plan.valid_from.getTime() <= at.getTime()
      && (plan.valid_to == null || at.getTime() < plan.valid_to.getTime())
    )) ?? null
  )
}

const deriveLogicalTariffLifecycle = (
  versions: ChargingPlan[],
  currentVersion: ChargingPlan | null,
  nextVersion: ChargingPlan | null,
  today: Date,
): LogicalTariffLifecycle => {
  const finalEffectiveVersion = versions.at(-1) ?? null
  const finalActiveDate = finalEffectiveVersion?.valid_to
    ? formatUtcDate(addUtcDays(finalEffectiveVersion.valid_to, -1))
    : null

  if (currentVersion) {
    const endingToday = currentVersion.valid_to?.getTime() === addUtcDays(startOfUtcDay(today), 1).getTime()

    return {
      kind: endingToday && !nextVersion ? 'ending_today' : 'current',
      finalEffectiveVersion,
      finalActiveDate,
    }
  }

  return {
    kind: nextVersion ? 'scheduled' : 'retired',
    finalEffectiveVersion,
    finalActiveDate,
  }
}

/** Derives what the card states: the listed prices, their known dates and the next change. */
const deriveCardPrices = (
  versions: ChargingPlan[],
  currentVersion: ChargingPlan | null,
  nextVersion: ChargingPlan | null,
  today: Date,
): Pick<LogicalTariff, 'shownVersion' | 'dateLabels' | 'endsToday' | 'upcomingVisibility'> => {
  // The card dates the price run that applies now, or the one that applies first.
  const hasNeverApplied = versions.length > 0 && versions[0].valid_from.getTime() > today.getTime()
  const datedVersion = currentVersion ?? (hasNeverApplied ? versions[0] : null)
  // A tariff returning after a gap lists its prices only shortly before they apply.
  const returningVersion = !datedVersion && nextVersion && isWithinPreviewWindow(nextVersion.valid_from, today)
    ? nextVersion
    : null
  // A same-price version may start first; the preview skips to the end of the run.
  const lastOfRun = datedVersion && findLastOfPriceRun(versions, datedVersion)
  const versionAfterRun = lastOfRun
    ? getLaterVersions(versions, lastOfRun)
      .find((plan) => plan.valid_from.getTime() > today.getTime()) ?? null
    : null

  // Only known dates are stated; the card never infers why prices change.
  const startLabel = !currentVersion && nextVersion
    ? `Starts ${formatLongDisplayDate(nextVersion.valid_from)}`
    : null
  // Unlike the ending-today lifecycle, this also holds when a version resumes after a gap.
  const endsToday = lastOfRun?.valid_to?.getTime() === addUtcDays(startOfUtcDay(today), 1).getTime()
    && !versions.some((version) => followsDirectly(lastOfRun, version))
  const upcomingVisibility = getUpcomingVisibility(datedVersion, lastOfRun, versionAfterRun, today)
  // The comparison already states the last day, so only a gap is left to name.
  const endLabel = upcomingVisibility.kind === 'preview'
    ? lastOfRun && versionAfterRun && getPauseLabel(lastOfRun, versionAfterRun)
    : lastOfRun && getRunEndLabel(versions, lastOfRun, endsToday)

  return {
    shownVersion: datedVersion ?? returningVersion,
    dateLabels: [startLabel, endLabel].filter((label): label is string => Boolean(label)),
    endsToday,
    upcomingVisibility,
  }
}

export const buildLogicalTariffs = (plans: ChargingPlan[], today: Date): LogicalTariff[] => {
  const groups = new Map<string, ChargingPlan[]>()

  for (const rawPlan of plans) {
    const plan = hydrateChargingPlanDates(rawPlan)

    if (isDeleted(plan)) {
      continue
    }

    const key = getLogicalTariffKey(plan)
    const versions = groups.get(key)

    if (versions) {
      versions.push(plan)
    } else {
      groups.set(key, [plan])
    }
  }

  return [...groups.entries()]
    .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
    .map(([key, groupPlans]) => {
      const versions = sortPlansByStartDate(groupPlans)
      const prices = versions.filter(hasPricePeriod)
      const currentVersion = resolveEffectivePlanForDate(prices, today)
      const nextVersion = prices.find((plan) => plan.valid_from.getTime() > today.getTime()) ?? null

      const history = prices.map((plan): LogicalTariffHistoryRow => ({
        plan,
        labels: [getTemporalLabel(plan, today)],
        startDate: formatUtcDate(plan.valid_from),
        endDateInclusive: plan.valid_to ? formatUtcDate(addUtcDays(plan.valid_to, -1)) : null,
      }))

      const lifecycle = deriveLogicalTariffLifecycle(prices, currentVersion, nextVersion, today)

      return {
        key,
        providerId: versions[0].provider_id,
        name: trimTariffName(versions[0].name),
        versions,
        priceVersions: prices,
        currentVersion,
        nextVersion,
        lifecycle,
        ...deriveCardPrices(prices, currentVersion, nextVersion, today),
        history,
      }
    })
}
