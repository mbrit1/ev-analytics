import type { ChargingSession } from '../../charging-sessions'
import { createMonthPeriod, getCalendarMonth, shiftCalendarMonth, localDayNumber, type AnalyticsPeriodBounds } from './analyticsPeriods'
import { roundNonNegativeRationalCents } from './baseFees'
import { checkDrivingOdometers, contradicts, hasOdometer, type WithOdometer } from './drivingOdometers'
import { feesForInterval, type TariffHistory } from './providerBaseFees'

type DrivingPeriod = Pick<AnalyticsPeriodBounds, 'startUtc' | 'endUtc'>
type Reading = WithOdometer & { start_soc_percentage: number }

/** Metrics for one measured interval, or the reason it cannot be measured. */
export type DrivingResult = {
  suspects: WithOdometer[]
  /** Unresolved conflicts, including values outside the window that contradict one inside. */
  ambiguous: WithOdometer[]
} & (
  | { status: 'unavailable'; reason: 'readings' | 'distance' | 'charges' | 'battery' | 'calibration' | 'ambiguous' }
  | {
      status: 'ready'
      firstDate: Date
      lastDate: Date
      distanceKm: number
      kwhPer100Km: number
      centsPer100Km: number | null
    }
)

function validSoc(value?: number): value is number {
  return value != null && Number.isInteger(value) && value >= 0 && value <= 100
}

// Session entry accepts four decimal places. Sum at that precision so the
// order of charges on the same day cannot change a rounding tie.
const UNITS_PER_KWH = 10_000

function energyUnits(kwh: number) {
  if (!Number.isFinite(kwh) || kwh <= 0) return null
  const units = Math.round(kwh * UNITS_PER_KWH)
  return Number.isSafeInteger(units) && units > 0 ? units : null
}

function medianEnergyPerPoint(sessions: readonly ChargingSession[]) {
  const samples = sessions.flatMap(({ start_soc_percentage: start, end_soc_percentage: end, kwh_billed }) => {
    const units = energyUnits(kwh_billed)
    return validSoc(start) && validSoc(end) && units !== null && end - start >= 30
      ? [{ units, gain: end - start }] : []
  }).sort((a, b) => a.units / a.gain - b.units / b.gain)
  if (samples.length < 5) return null
  const middle = Math.floor(samples.length / 2)
  const upper = samples[middle]
  if (samples.length % 2) return upper
  const lower = samples[middle - 1]
  // Keep the mean of the two ratios as a fraction until applying the SoC change.
  return {
    units: lower.units * upper.gain + upper.units * lower.gain,
    gain: 2 * lower.gain * upper.gain,
  }
}

function boundaryReadings(rows: ChargingSession[], suspects: Set<ChargingSession>) {
  const days = new Map<number, ChargingSession[]>()
  for (const row of rows) {
    const day = localDayNumber(row.session_timestamp)
    const group = days.get(day) ?? []
    group.push(row)
    days.set(day, group)
  }

  let first: Reading | undefined
  let last: Reading | undefined
  for (const day of days.values()) {
    if (!day.every(hasOdometer) || day.some(row => suspects.has(row))) continue
    // Tied charges have no known order, so neither can start or end the
    // interval. Any other reading separates the charges before and after it.
    const tied = (s: Reading) => day.some(other => other !== s && other.odometer_km === s.odometer_km)
    const readings = day.filter((s): s is Reading => validSoc(s.start_soc_percentage)).filter(s => !tied(s))
    if (!readings.length) continue

    first ??= readings[0]
    const latest = readings[readings.length - 1]
    if (latest !== first) last = latest
  }
  return { first, last }
}

function measuredFees(active: ChargingSession[], history: TariffHistory, first: Date, last: Date) {
  const startUtc = new Date(first.getFullYear(), first.getMonth(), first.getDate())
  const endUtc = new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1)
  const { feesByProvider } = feesForInterval(
    active, history.status === 'ready' ? history.planVersions : [], { startUtc, endUtc },
  )
  let cents = 0
  for (const fees of feesByProvider.values()) {
    if (fees.status !== 'ready') return null
    cents += roundNonNegativeRationalCents(fees.feeCents)
  }
  return cents
}

// Keep the products exact until the final division. In particular, a
// half-cent remainder must survive even when the numerator exceeds 2^53.
function ratio(numerator: bigint, denominator: bigint): number {
  return Number(numerator / denominator) + Number(numerator % denominator) / Number(denominator)
}

/** Prepares the local history once for all requested reporting periods. */
export function createDrivingCalculator(sessions: readonly ChargingSession[]) {
  // Older local receipts can carry a serialized timestamp. Normalize before
  // ordering so that all charges in the Summary window also reach Driving.
  const active = sessions.flatMap(session => {
    if (session.deleted_at) return []
    const value: unknown = session.session_timestamp
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? [session] : []
    if (typeof value !== 'string' && typeof value !== 'number') return []
    const date = new Date(value)
    return Number.isFinite(date.getTime()) ? [{ ...session, session_timestamp: date }] : []
  }).sort((a, b) => localDayNumber(a.session_timestamp) - localDayNumber(b.session_timestamp)
    || (hasOdometer(a) ? a.odometer_km : Infinity) - (hasOdometer(b) ? b.odometer_km : Infinity))
  const checks = checkDrivingOdometers(active)
  const perPoint = medianEnergyPerPoint(active)
  return ({ startUtc, endUtc }: DrivingPeriod, history: TariffHistory): DrivingResult => {
    const rows = active.filter(s => s.session_timestamp >= startUtc && s.session_timestamp < endUtc)
    const warnings = {
      suspects: rows.filter((s): s is WithOdometer => checks.suspects.has(s)),
      ambiguous: rows.filter((s): s is WithOdometer => checks.ambiguous.has(s)),
    }
    if (warnings.ambiguous.length) {
      // The wrong value can be on the other side of the period boundary.
      const inside = new Set<ChargingSession>(warnings.ambiguous)
      const ambiguous = active.filter((s): s is WithOdometer => inside.has(s)
        || (checks.ambiguous.has(s) && hasOdometer(s) && warnings.ambiguous.some(other => contradicts(s, other))))
      return { ...warnings, ambiguous, status: 'unavailable', reason: 'ambiguous' }
    }
    const { first, last } = boundaryReadings(rows, checks.suspects)
    if (!first || !last) return { ...warnings, status: 'unavailable', reason: 'readings' }
    const distanceKm = last.odometer_km - first.odometer_km
    if (distanceKm < 500) return { ...warnings, status: 'unavailable', reason: 'distance' }
    if (perPoint === null) return { ...warnings, status: 'unavailable', reason: 'calibration' }
    const charges = rows.slice(rows.indexOf(first), rows.indexOf(last))
    let billed = 0
    let spend = 0
    for (const charge of charges) {
      const units = energyUnits(charge.kwh_billed)
      if (units === null || !Number.isSafeInteger(charge.total_cost) || charge.total_cost < 0) {
        return { ...warnings, status: 'unavailable', reason: 'charges' }
      }
      billed += units
      spend += charge.total_cost
    }
    if (!Number.isSafeInteger(billed) || !Number.isSafeInteger(spend)) {
      return { ...warnings, status: 'unavailable', reason: 'charges' }
    }

    // Express both energy amounts over the median's denominator. The ratio
    // of corrected to billed energy prices the change at the weighted rate.
    const change = first.start_soc_percentage - last.start_soc_percentage
    const scaledBilled = BigInt(billed) * BigInt(perPoint.gain)
    const corrected = scaledBilled + BigInt(change) * BigInt(perPoint.units)
    if (corrected <= 0n) return { ...warnings, status: 'unavailable', reason: 'battery' }
    const distance = BigInt(distanceKm)
    const fees = measuredFees(active, history, first.session_timestamp, last.session_timestamp)
    const centsPer100Km = fees === null ? null : ratio(
      (BigInt(spend) * corrected + BigInt(fees) * scaledBilled) * 100n,
      scaledBilled * distance,
    )
    return {
      ...warnings,
      status: 'ready',
      distanceKm,
      firstDate: first.session_timestamp,
      lastDate: last.session_timestamp,
      kwhPer100Km: ratio(corrected * 100n, BigInt(UNITS_PER_KWH * perPoint.gain) * distance),
      centsPer100Km,
    }
  }
}

/** One local month and its measured interval, including gaps. */
export interface DrivingMonth {
  date: Date
  result: DrivingResult
}

/** Reuses the full-history calibration and odometer checks across the calendar window. */
export function calculateDrivingTrends(
  calculate: ReturnType<typeof createDrivingCalculator>, history: TariffHistory, now: Date,
): DrivingMonth[] {
  const current = getCalendarMonth(now)
  return Array.from({ length: 12 }, (_, i) => {
    const period = createMonthPeriod(shiftCalendarMonth(current, i - 11), now)
    return { date: period.startUtc, result: calculate(period, history) }
  })
}
