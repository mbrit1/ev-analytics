import {
  getLogicalTariffKey,
  normalizeTariffName,
  type ChargingPlan,
} from '../../charging-plans'
import type { ChargingSession } from '../../charging-sessions'

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000

/** Neutral starting value for exact cent sums. */
export const ZERO_CENTS: RationalCents = { numerator: 0n, denominator: 1n }

interface LogicalTariffTimeline {
  normalizedName: string
  displayName: string
  versions: ChargingPlan[]
}

interface ActiveInterval {
  start: number
  end: number
  daysInMonth: number
}

/** Exact cent amount, kept as a fraction until the caller rounds it. */
export interface RationalCents {
  numerator: bigint
  denominator: bigint
}

/** Canonical `YYYY-MM` month in the user's local calendar. */
export type LocalMonthKey = string

/** Diagnostic for two qualifying paid tariffs whose intervals overlap. */
export interface TariffConflict {
  providerId: string
  tariffNames: readonly [string, string]
  month: LocalMonthKey
}

/** Calendar days whose share of a monthly fee counts. */
export interface CountedDays {
  /** First calendar day that counts, as UTC midnight. Omitted for a lifetime total. */
  countedFrom?: Date
  /** First calendar day that no longer counts, as UTC midnight. */
  countedUntil: Date
}

/** Pure input for the base fee calculation. */
export interface ProviderBaseFeesInput extends CountedDays {
  /** Sessions that qualify tariff months. The caller excludes deleted ones. */
  activeSessions: readonly ChargingSession[]
  chargingPlanVersions: readonly ChargingPlan[]
}

/** Unrounded base fees of one saved provider, or why they are unknown. */
export type ProviderBaseFees =
  | { status: 'ready'; feeCents: RationalCents }
  | { status: 'missing_tariff_history' }
  | {
      status: 'overlapping_paid_tariffs'
      conflicts: readonly [TariffConflict, ...TariffConflict[]]
    }

/** Creates UTC midnight for a calendar day, including years below 100. */
export function createUtcCalendarDate(year: number, month: number, day: number): Date {
  const date = new Date(0)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCFullYear(year, month, day)
  return date
}

function toUtcCalendarDate(value: Date): Date {
  return createUtcCalendarDate(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate(),
  )
}

function formatLocalMonthKey(value: Date): LocalMonthKey {
  const year = `${value.getFullYear()}`.padStart(4, '0')
  const month = `${value.getMonth() + 1}`.padStart(2, '0')
  return `${year}-${month}`
}

function parseLocalMonthKey(value: LocalMonthKey): {
  start: Date
  end: Date
  days: number
} {
  const [year, month] = value.split('-').map(Number)
  const start = createUtcCalendarDate(year, month - 1, 1)
  const end = createUtcCalendarDate(year, month, 1)

  return {
    start,
    end,
    days: (end.getTime() - start.getTime()) / MILLISECONDS_PER_DAY,
  }
}

/** Orders strings by code unit so results do not depend on the locale. */
export function compareStrings(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function isPlanSession(
  session: ChargingSession,
): session is Extract<ChargingSession, { session_mode: 'plan' }> {
  return session.session_mode === 'plan'
}

/** Lists the tariff versions whose history the fees of these sessions need. */
export function getReferencedPlanIds(sessions: readonly ChargingSession[]): string[] {
  return [...new Set(sessions.flatMap((session) => {
    if (
      session.deleted_at
      || session.session_mode === 'ad_hoc'
      || !session.tariff_plan_id
    ) {
      return []
    }

    return [session.tariff_plan_id]
  }))].sort()
}

/**
 * Returns the saved provider whose fees a plan session belongs to.
 *
 * The tariff version decides; the session's own provider is used only when
 * that version is missing.
 */
export function getFeeProviderId(
  session: Extract<ChargingSession, { session_mode: 'plan' }>,
  referencedPlan: ChargingPlan | undefined,
): string {
  return referencedPlan?.provider_id ?? session.provider_id
}

function addQualifiedMonth(
  qualifiedMonths: Map<string, Set<LocalMonthKey>>,
  logicalTariffKey: string,
  month: LocalMonthKey,
): void {
  const months = qualifiedMonths.get(logicalTariffKey)
  if (months) {
    months.add(month)
    return
  }

  qualifiedMonths.set(logicalTariffKey, new Set([month]))
}

function getActiveInterval(
  plan: ChargingPlan,
  month: LocalMonthKey,
  { countedFrom, countedUntil }: CountedDays,
): ActiveInterval | null {
  const period = parseLocalMonthKey(month)
  const horizon = new Date(Math.min(period.end.getTime(), countedUntil.getTime()))
  const planStart = toUtcCalendarDate(plan.valid_from)
  const planEnd = plan.valid_to ? toUtcCalendarDate(plan.valid_to) : horizon
  const intersectionStart = Math.max(
    period.start.getTime(),
    planStart.getTime(),
    countedFrom?.getTime() ?? -Infinity,
  )
  const intersectionEnd = Math.min(horizon.getTime(), planEnd.getTime())

  if (intersectionEnd <= intersectionStart) {
    return null
  }

  return {
    start: intersectionStart,
    end: intersectionEnd,
    daysInMonth: period.days,
  }
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  let divisor = right
  let remainder = left

  while (divisor !== 0n) {
    const next = remainder % divisor
    remainder = divisor
    divisor = next
  }

  return remainder < 0n ? -remainder : remainder
}

/** Adds two exact cent amounts without rounding. */
export function addRationalCents(
  total: RationalCents,
  { numerator, denominator }: RationalCents,
): RationalCents {
  if (numerator === 0n) {
    return total
  }

  const sharedDenominator = greatestCommonDivisor(total.denominator, denominator)
  const totalMultiplier = denominator / sharedDenominator
  const additionMultiplier = total.denominator / sharedDenominator
  const combinedNumerator = (
    total.numerator * totalMultiplier
    + numerator * additionMultiplier
  )
  const combinedDenominator = total.denominator * totalMultiplier
  const reduction = greatestCommonDivisor(combinedNumerator, combinedDenominator)

  return {
    numerator: combinedNumerator / reduction,
    denominator: combinedDenominator / reduction,
  }
}

function addVersionContribution(
  total: RationalCents,
  plan: ChargingPlan,
  month: LocalMonthKey,
  countedDays: CountedDays,
): RationalCents {
  const interval = getActiveInterval(plan, month, countedDays)
  if (!interval || plan.monthly_base_fee === 0) {
    return total
  }

  const activeDays = (interval.end - interval.start) / MILLISECONDS_PER_DAY
  return addRationalCents(total, {
    numerator: BigInt(plan.monthly_base_fee) * BigInt(activeDays),
    denominator: BigInt(interval.daysInMonth),
  })
}

/** Rounds an exact, non-negative cent amount to whole cents, half up. */
export function roundNonNegativeRationalCents(total: RationalCents): number {
  const wholeCents = total.numerator / total.denominator
  const remainder = total.numerator % total.denominator
  const rounded = remainder * 2n >= total.denominator
    ? wholeCents + 1n
    : wholeCents

  return Number(rounded)
}

function wasCancelledBeforeTakingEffect(plan: ChargingPlan): boolean {
  return Boolean(
    plan.deleted_at
    && plan.deleted_at.getTime() < plan.valid_from.getTime(),
  )
}

function createLogicalTariffTimelines(
  plans: readonly ChargingPlan[],
): Map<string, LogicalTariffTimeline> {
  const timelines = new Map<string, LogicalTariffTimeline>()

  for (const plan of plans) {
    if (wasCancelledBeforeTakingEffect(plan)) {
      continue
    }

    const key = getLogicalTariffKey(plan)
    const existing = timelines.get(key)
    if (existing) {
      existing.versions.push(plan)
      continue
    }

    timelines.set(key, {
      normalizedName: normalizeTariffName(plan.name),
      displayName: plan.name.trim(),
      versions: [plan],
    })
  }

  for (const timeline of timelines.values()) {
    timeline.versions.sort((left, right) => (
      left.valid_from.getTime() - right.valid_from.getTime()
      || compareStrings(left.id, right.id)
    ))
    timeline.displayName = timeline.versions[0]?.name.trim() ?? timeline.normalizedName
  }

  return timelines
}

function haveOverlappingPaidIntervals(
  left: LogicalTariffTimeline,
  right: LogicalTariffTimeline,
  month: LocalMonthKey,
  countedDays: CountedDays,
): boolean {
  for (const leftVersion of left.versions) {
    if (leftVersion.monthly_base_fee <= 0) {
      continue
    }

    const leftInterval = getActiveInterval(leftVersion, month, countedDays)
    if (!leftInterval) {
      continue
    }

    for (const rightVersion of right.versions) {
      if (rightVersion.monthly_base_fee <= 0) {
        continue
      }

      const rightInterval = getActiveInterval(rightVersion, month, countedDays)
      if (
        rightInterval
        && Math.max(leftInterval.start, rightInterval.start)
          < Math.min(leftInterval.end, rightInterval.end)
      ) {
        return true
      }
    }
  }

  return false
}

function findTariffConflicts(
  providerId: string,
  qualifiedMonths: ReadonlyMap<string, ReadonlySet<LocalMonthKey>>,
  timelines: ReadonlyMap<string, LogicalTariffTimeline>,
  countedDays: CountedDays,
): TariffConflict[] {
  const allMonths = new Set<LocalMonthKey>()
  for (const months of qualifiedMonths.values()) {
    for (const month of months) {
      allMonths.add(month)
    }
  }

  const conflicts: TariffConflict[] = []
  for (const month of [...allMonths].sort(compareStrings)) {
    const qualifyingTimelines = [...qualifiedMonths]
      .filter(([, months]) => months.has(month))
      .map(([key]) => timelines.get(key))
      .filter((timeline): timeline is LogicalTariffTimeline => Boolean(timeline))
      .sort((left, right) => compareStrings(left.normalizedName, right.normalizedName))

    for (let leftIndex = 0; leftIndex < qualifyingTimelines.length; leftIndex += 1) {
      for (
        let rightIndex = leftIndex + 1;
        rightIndex < qualifyingTimelines.length;
        rightIndex += 1
      ) {
        const left = qualifyingTimelines[leftIndex]
        const right = qualifyingTimelines[rightIndex]
        if (haveOverlappingPaidIntervals(left, right, month, countedDays)) {
          conflicts.push({
            providerId,
            tariffNames: [left.displayName, right.displayName],
            month,
          })
        }
      }
    }
  }

  return conflicts
}

function sumBaseFees(
  qualifiedMonths: ReadonlyMap<string, ReadonlySet<LocalMonthKey>>,
  timelines: ReadonlyMap<string, LogicalTariffTimeline>,
  countedDays: CountedDays,
): RationalCents {
  let total = ZERO_CENTS

  for (const [logicalTariffKey, months] of qualifiedMonths) {
    const versions = timelines.get(logicalTariffKey)?.versions ?? []
    for (const month of months) {
      for (const version of versions) {
        total = addVersionContribution(total, version, month, countedDays)
      }
    }
  }

  return total
}

/**
 * Calculates the base fees of every saved provider used by a plan session.
 *
 * A tariff's fee counts in each local calendar month with at least one
 * session on it, prorated by the counted days on which its versions were
 * active. Providers without a plan session have no entry. A problem
 * affects only its own provider; missing history takes precedence over
 * overlaps because the overlap check would be incomplete.
 */
export function calculateProviderBaseFees(
  input: ProviderBaseFeesInput,
): Map<string, ProviderBaseFees> {
  const plansById = new Map(
    input.chargingPlanVersions.map((plan) => [plan.id, plan]),
  )
  const timelines = createLogicalTariffTimelines(input.chargingPlanVersions)

  const providersWithMissingHistory = new Set<string>()
  const qualifiedMonthsByProvider = new Map<string, Map<string, Set<LocalMonthKey>>>()
  for (const session of input.activeSessions) {
    if (!isPlanSession(session)) {
      continue
    }

    const referencedPlan = session.tariff_plan_id
      ? plansById.get(session.tariff_plan_id)
      : undefined
    const providerId = getFeeProviderId(session, referencedPlan)
    if (!referencedPlan) {
      providersWithMissingHistory.add(providerId)
      continue
    }

    const qualifiedMonths = qualifiedMonthsByProvider.get(providerId)
      ?? new Map<string, Set<LocalMonthKey>>()
    qualifiedMonthsByProvider.set(providerId, qualifiedMonths)
    addQualifiedMonth(
      qualifiedMonths,
      getLogicalTariffKey(referencedPlan),
      formatLocalMonthKey(new Date(session.session_timestamp)),
    )
  }

  const baseFees = new Map<string, ProviderBaseFees>()
  for (const providerId of providersWithMissingHistory) {
    baseFees.set(providerId, { status: 'missing_tariff_history' })
  }

  for (const [providerId, qualifiedMonths] of qualifiedMonthsByProvider) {
    if (providersWithMissingHistory.has(providerId)) {
      continue
    }

    const [firstConflict, ...remainingConflicts] = findTariffConflicts(
      providerId,
      qualifiedMonths,
      timelines,
      input,
    )
    baseFees.set(providerId, firstConflict
      ? {
          status: 'overlapping_paid_tariffs',
          conflicts: [firstConflict, ...remainingConflicts],
        }
      : {
          status: 'ready',
          feeCents: sumBaseFees(qualifiedMonths, timelines, input),
        })
  }

  return baseFees
}
