import type { ChargingPlan } from './types'

export type LogicalTariffHistoryLabel = 'Current' | 'Scheduled' | 'Past'

export const PREVIEW_THRESHOLD_DAYS = 7

export interface UpcomingTariffChange {
  label: 'Domestic AC' | 'Domestic DC' | 'Roaming AC' | 'Roaming DC' | 'Monthly Base Fee' | 'Session Fee'
  valueCents: number | null
}

export type LogicalTariffUpcomingVisibility =
  | { kind: 'none' }
  | {
      kind: 'preview'
      effectiveDate: string
      label: string
      changes: UpcomingTariffChange[]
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

export interface LogicalTariff {
  key: string
  providerId: string
  name: string
  versions: ChargingPlan[]
  currentVersion: ChargingPlan | null
  nextVersion: ChargingPlan | null
  lifecycle: LogicalTariffLifecycle
  /** Card copy for the known start or end of the prices; null when neither applies. */
  dateLabel: string | null
  upcomingVisibility: LogicalTariffUpcomingVisibility
  history: LogicalTariffHistoryRow[]
}

export interface CurrentChargingPlanOptions {
  at: Date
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

const sortPlansByStartDate = (plans: ChargingPlan[]): ChargingPlan[] =>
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

const PRICE_PREVIEW_FIELDS = [
  ['ac_price_per_kwh', 'Domestic AC'],
  ['dc_price_per_kwh', 'Domestic DC'],
  ['roaming_ac_price_per_kwh', 'Roaming AC'],
  ['roaming_dc_price_per_kwh', 'Roaming DC'],
  ['monthly_base_fee', 'Monthly Base Fee'],
  ['session_fee', 'Session Fee'],
] as const

const startOfUtcDay = (date: Date): Date =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))

const getDaysUntilChange = (effectiveDate: Date, today: Date): number => {
  const msPerDay = 1000 * 60 * 60 * 24

  return Math.ceil(
    (startOfUtcDay(effectiveDate).getTime() - startOfUtcDay(today).getTime()) / msPerDay,
  )
}

/** Formats a UTC calendar day for user-facing tariff copy, such as `01 Jan 2027`. */
export const formatLongDisplayDate = (date: Date): string => FULL_DATE_FORMATTER.format(date)

const buildUpcomingChangePreview = (
  currentVersion: ChargingPlan | null,
  nextVersion: ChargingPlan,
): UpcomingTariffChange[] =>
  PRICE_PREVIEW_FIELDS.flatMap(([field, label]) => {
    // Synced rows can hold null where local rows omit a price; both mean unavailable.
    const currentValue = currentVersion?.[field] ?? null
    const nextValue = nextVersion[field] ?? null

    return currentValue === nextValue ? [] : [{ label, valueCents: nextValue }]
  })

export const getTariffUpdateVisibility = (
  currentVersion: ChargingPlan | null,
  nextVersion: ChargingPlan | null,
  today: Date,
): LogicalTariffUpcomingVisibility => {
  if (!nextVersion) {
    return { kind: 'none' }
  }

  const daysUntilChange = getDaysUntilChange(nextVersion.valid_from, today)

  // Upcoming prices start after today; anything effective by now is not upcoming.
  if (daysUntilChange <= 0 || daysUntilChange > PREVIEW_THRESHOLD_DAYS) {
    return { kind: 'none' }
  }

  const changes = buildUpcomingChangePreview(currentVersion, nextVersion)

  if (changes.length === 0) {
    return { kind: 'none' }
  }

  return {
    kind: 'preview',
    effectiveDate: formatUtcDate(nextVersion.valid_from),
    label: `From ${formatLongDisplayDate(nextVersion.valid_from)}`,
    changes,
  }
}

/** Describes only known dates; it never infers why prices change. */
const getTariffDateLabel = (
  versions: ChargingPlan[],
  currentVersion: ChargingPlan | null,
  nextVersion: ChargingPlan | null,
  today: Date,
): string | null => {
  if (!currentVersion) {
    return nextVersion ? `Starts ${formatLongDisplayDate(nextVersion.valid_from)}` : null
  }

  const end = currentVersion.valid_to
  if (!end) {
    return null
  }

  const lastDay = addUtcDays(end, -1)

  if (versions.some((version) => version.valid_from.getTime() === end.getTime())) {
    return `Prices until ${formatLongDisplayDate(lastDay)}`
  }

  // Unlike the ending-today lifecycle, this also holds when a version resumes after a gap.
  return lastDay.getTime() === startOfUtcDay(today).getTime()
    ? 'Ends today'
    : `Ends ${formatLongDisplayDate(lastDay)}`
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
      const currentVersion = resolveEffectivePlanForDate(versions, today)
      const nextVersion = versions.find((plan) => plan.valid_from.getTime() > today.getTime()) ?? null

      const history = versions.map((plan): LogicalTariffHistoryRow => ({
        plan,
        labels: [getTemporalLabel(plan, today)],
        startDate: formatUtcDate(plan.valid_from),
        endDateInclusive: plan.valid_to ? formatUtcDate(addUtcDays(plan.valid_to, -1)) : null,
      }))

      const upcomingVisibility = getTariffUpdateVisibility(currentVersion, nextVersion, today)
      const lifecycle = deriveLogicalTariffLifecycle(versions, currentVersion, nextVersion, today)

      return {
        key,
        providerId: versions[0].provider_id,
        name: trimTariffName(versions[0].name),
        versions,
        currentVersion,
        nextVersion,
        lifecycle,
        dateLabel: getTariffDateLabel(versions, currentVersion, nextVersion, today),
        upcomingVisibility,
        history,
      }
    })
}

export const buildCurrentChargingPlans = (
  plans: ChargingPlan[],
  options: CurrentChargingPlanOptions,
): ChargingPlan[] =>
  buildLogicalTariffs(plans, options.at)
    .flatMap((logicalTariff) => (logicalTariff.currentVersion ? [logicalTariff.currentVersion] : []))
    .sort((left, right) => {
      const providerCompare = left.provider_id.localeCompare(right.provider_id)
      if (providerCompare !== 0) {
        return providerCompare
      }

      const nameCompare = trimTariffName(left.name).localeCompare(trimTariffName(right.name))
      if (nameCompare !== 0) {
        return nameCompare
      }

      return left.valid_from.getTime() - right.valid_from.getTime()
    })
