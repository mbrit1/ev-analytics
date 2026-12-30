import type { ChargingPlan } from '../../charging-plans'
import type { ChargingSession } from '../../charging-sessions'
import type { AnalyticsPeriod } from './analyticsPeriods'
import {
  calculateProviderBaseFees,
  compareStrings,
  createUtcCalendarDate,
  getFeeProviderId,
  roundNonNegativeRationalCents,
  type ProviderBaseFees,
} from './baseFees'
import {
  normalizeProviderName,
  poolBaseFees,
  type BillingProviderBreakdown,
  type ProviderRowBaseFee,
} from './billingProviderBreakdown'

/** Tariff versions the fees are read from, or the fact that reading failed. */
export type TariffHistory =
  | { status: 'ready'; planVersions: readonly ChargingPlan[] }
  | { status: 'unreadable' }

/** Pure input for the base fees of the selected period. */
export interface ProviderBaseFeesOfPeriodInput {
  /** All local sessions, because those outside the period can qualify a month. */
  sessions: readonly ChargingSession[]
  tariffHistory: TariffHistory
  period: AnalyticsPeriod
}

/** Local instants that bound the calendar months a period touches. */
function getTouchedMonths(period: Pick<AnalyticsPeriod, 'startUtc' | 'endUtc'>): { start: Date; end: Date } {
  const lastDay = new Date(period.endUtc)
  lastDay.setDate(lastDay.getDate() - 1)
  return {
    start: new Date(period.startUtc.getFullYear(), period.startUtc.getMonth(), 1),
    end: new Date(lastDay.getFullYear(), lastDay.getMonth() + 1, 1),
  }
}

function toCalendarDay(localDate: Date): Date {
  return createUtcCalendarDate(
    localDate.getFullYear(),
    localDate.getMonth(),
    localDate.getDate(),
  )
}

function toRowBaseFee(fees: ProviderBaseFees | undefined): ProviderRowBaseFee | undefined {
  if (!fees) return undefined
  if (fees.status === 'missing_tariff_history') {
    return { status: 'unavailable', problems: [{ reason: 'missing_tariff_history' }] }
  }
  if (fees.status === 'overlapping_paid_tariffs') {
    return {
      status: 'unavailable',
      problems: [{ reason: 'overlapping_paid_tariffs', conflicts: fees.conflicts }],
    }
  }
  // A fee below half a cent still counts, so the exact amount decides.
  return fees.feeCents.numerator > 0n
    ? { status: 'ready', feeCents: roundNonNegativeRationalCents(fees.feeCents) }
    : undefined
}

/**
 * Maps each saved provider to the row of its newest tariff session in the
 * period, so that a provider recorded under two names is charged once.
 */
function findRowByProvider(
  sessions: readonly ChargingSession[],
  period: AnalyticsPeriod,
  planVersions: readonly ChargingPlan[],
): Map<string, string> {
  const plansById = new Map(planVersions.map((plan) => [plan.id, plan]))
  const oldestFirst = sessions
    .flatMap((session) => {
      const timestamp = new Date(session.session_timestamp).getTime()
      return session.session_mode === 'plan'
        && timestamp >= period.startUtc.getTime()
        && timestamp < period.endUtc.getTime()
        ? [{ session, timestamp }]
        : []
    })
    .sort((left, right) => (
      left.timestamp - right.timestamp || compareStrings(left.session.id, right.session.id)
    ))

  return new Map(oldestFirst.map(({ session }) => [
    getFeeProviderId(session, plansById.get(session.tariff_plan_id)),
    normalizeProviderName(session.provider_name_snapshot),
  ]))
}

/**
 * Finds the providers' base fees for an interval.
 *
 * Any session in a month the interval touches can qualify a tariff. The fee
 * then counts for the days of the interval, or through the end of its last
 * month if `fullMonth` is set, so that a month in progress counts in full.
 */
export function feesForInterval(
  sessions: readonly ChargingSession[],
  planVersions: readonly ChargingPlan[],
  period: Pick<AnalyticsPeriod, 'startUtc' | 'endUtc'>,
  fullMonth = false,
) {
  const touchedMonths = getTouchedMonths(period)
  const qualifyingSessions = sessions.filter((session) => {
    const timestamp = new Date(session.session_timestamp)
    return !session.deleted_at
      && timestamp >= touchedMonths.start
      && timestamp < touchedMonths.end
  })
  const feesByProvider = calculateProviderBaseFees({
    activeSessions: qualifyingSessions,
    chargingPlanVersions: planVersions,
    countedFrom: toCalendarDay(period.startUtc),
    countedUntil: toCalendarDay(fullMonth ? touchedMonths.end : period.endUtc),
  })

  return { qualifyingSessions, feesByProvider }
}

/**
 * Adds the base fees counted for the selected period to the provider rows.
 *
 * A calendar month counts in full, also while it is in progress; a rolling
 * range counts its own days. Every session in a month the period touches can
 * qualify a tariff, including those outside the period.
 */
export function addProviderBaseFees(
  breakdown: BillingProviderBreakdown,
  { sessions, tariffHistory, period }: ProviderBaseFeesOfPeriodInput,
): BillingProviderBreakdown {
  const planVersions = tariffHistory.status === 'ready' ? tariffHistory.planVersions : []
  const { qualifyingSessions, feesByProvider } = feesForInterval(
    sessions, planVersions, period, period.selection.kind === 'month',
  )
  const baseFeesByRow = new Map<string, (ProviderRowBaseFee | undefined)[]>()
  for (const [providerId, row] of findRowByProvider(qualifyingSessions, period, planVersions)) {
    const baseFee: ProviderRowBaseFee | undefined = tariffHistory.status === 'unreadable'
      ? { status: 'unavailable', problems: [{ reason: 'unreadable_tariff_history' }] }
      : toRowBaseFee(feesByProvider.get(providerId))
    baseFeesByRow.set(row, [...baseFeesByRow.get(row) ?? [], baseFee])
  }

  return {
    ...breakdown,
    groups: breakdown.groups.map((group) => {
      const baseFee = poolBaseFees(baseFeesByRow.get(group.normalizedName) ?? [])
      return baseFee ? { ...group, baseFee } : group
    }),
  }
}
