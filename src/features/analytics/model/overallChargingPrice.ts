import type { ChargingPlan } from '../../charging-plans'
import type { ChargingSession } from '../../charging-sessions'
import {
  ZERO_CENTS,
  addRationalCents,
  calculateProviderBaseFees,
  compareStrings,
  createUtcCalendarDate,
  roundNonNegativeRationalCents,
  type TariffConflict,
} from './baseFees'

export type { LocalMonthKey, TariffConflict } from './baseFees'

const CANONICAL_LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** Canonical `YYYY-MM-DD` date in the user's local calendar. */
export type LocalDateKey = string

/** Pure input for the lifetime Overall Price calculation. */
export interface OverallChargingPriceInput {
  sessions: readonly ChargingSession[]
  chargingPlanVersions: readonly ChargingPlan[]
  asOfLocalDate: LocalDateKey
}

/** Complete, trustworthy result of the lifetime Overall Price calculation. */
export type OverallChargingPriceResult =
  | { status: 'empty' }
  | {
      status: 'ready'
      sessionCount: number
      billedEnergyKwh: number
      sessionSpendCents: number
      fixedCostCents: number
      includedSpendCents: number
      overallPriceCtPerKwh: number
    }
  | {
      status: 'unavailable'
      reason: 'invalid_billed_energy'
    }
  | {
      status: 'unavailable'
      reason: 'missing_tariff_history'
    }
  | {
      status: 'unavailable'
      reason: 'overlapping_paid_tariffs'
      conflicts: readonly [TariffConflict, ...TariffConflict[]]
    }

function parseCanonicalLocalDate(value: string): Date {
  const match = CANONICAL_LOCAL_DATE_PATTERN.exec(value)
  if (!match) {
    throw new RangeError('asOfLocalDate must be a real date in YYYY-MM-DD format')
  }

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = createUtcCalendarDate(year, month - 1, day)

  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    throw new RangeError('asOfLocalDate must be a real date in YYYY-MM-DD format')
  }

  return parsed
}

/**
 * Calculates the weighted lifetime charging price from trusted local snapshots.
 *
 * Base fees count through the end of the current calendar month, because a
 * started month is paid in full.
 *
 * Throws `RangeError` when `asOfLocalDate` is not a real canonical local date.
 * Business-data completeness failures are returned as unavailable variants.
 */
export function calculateOverallChargingPrice(
  input: OverallChargingPriceInput,
): OverallChargingPriceResult {
  const asOfLocalDate = parseCanonicalLocalDate(input.asOfLocalDate)
  const activeSessions = input.sessions.filter((session) => !session.deleted_at)

  if (activeSessions.length === 0) {
    return { status: 'empty' }
  }

  if (activeSessions.some(
    (session) => !Number.isFinite(session.kwh_billed) || session.kwh_billed <= 0,
  )) {
    return { status: 'unavailable', reason: 'invalid_billed_energy' }
  }

  const billedEnergyKwh = activeSessions.reduce(
    (total, session) => total + session.kwh_billed,
    0,
  )
  if (!Number.isFinite(billedEnergyKwh) || billedEnergyKwh <= 0) {
    return { status: 'unavailable', reason: 'invalid_billed_energy' }
  }

  const providerBaseFees = [...calculateProviderBaseFees({
    activeSessions,
    chargingPlanVersions: input.chargingPlanVersions,
    countedUntil: createUtcCalendarDate(
      asOfLocalDate.getUTCFullYear(),
      asOfLocalDate.getUTCMonth() + 1,
      1,
    ),
  }).values()]

  if (providerBaseFees.some((fees) => fees.status === 'missing_tariff_history')) {
    return { status: 'unavailable', reason: 'missing_tariff_history' }
  }

  // The stable sort keeps each provider's tariff-name order within a month.
  const [firstConflict, ...remainingConflicts] = providerBaseFees
    .flatMap((fees) => fees.status === 'overlapping_paid_tariffs' ? fees.conflicts : [])
    .sort((left, right) => (
      compareStrings(left.month, right.month)
      || compareStrings(left.providerId, right.providerId)
    ))
  if (firstConflict) {
    return {
      status: 'unavailable',
      reason: 'overlapping_paid_tariffs',
      conflicts: [firstConflict, ...remainingConflicts],
    }
  }

  const exactFixedCostCents = providerBaseFees.reduce(
    (total, fees) => fees.status === 'ready'
      ? addRationalCents(total, fees.feeCents)
      : total,
    ZERO_CENTS,
  )

  const sessionSpendCents = activeSessions.reduce(
    (total, session) => total + session.total_cost,
    0,
  )
  const fixedCostCents = roundNonNegativeRationalCents(exactFixedCostCents)
  const includedSpendCents = sessionSpendCents + fixedCostCents

  return {
    status: 'ready',
    sessionCount: activeSessions.length,
    billedEnergyKwh,
    sessionSpendCents,
    fixedCostCents,
    includedSpendCents,
    overallPriceCtPerKwh: includedSpendCents / billedEnergyKwh,
  }
}
