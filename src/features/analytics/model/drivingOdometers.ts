import { isValidOdometer, odometerDistanceLimit } from '../../../shared/lib/odometer'
import type { ChargingSession } from '../../charging-sessions'
import { localDayNumber } from './analyticsPeriods'

/** A receipt with a usable distance measurement, whether or not it has SoC. */
export type WithOdometer = ChargingSession & { odometer_km: number }

/** A missing or malformed odometer cannot establish the order of a charge. */
export function hasOdometer(s: ChargingSession): s is WithOdometer {
  return isValidOdometer(s.odometer_km)
}

interface DailyRange {
  day: number
  low: number
  high: number
}

interface Span extends DailyRange {
  start: number
  size: number
}

// Measure from the last value of one day to the first of the next. The distance
// within each day has its own limit, so a long trip over two days is plausible.
function compatible(earlier: DailyRange, later: DailyRange) {
  return earlier.day < later.day && earlier.high <= later.low
    && later.low - earlier.high <= odometerDistanceLimit(later.day - earlier.day)
}

/**
 * Whether two odometer values contradict each other when compared directly.
 *
 * Values recorded between them can still make a long distance plausible. Use
 * this only to relate values that are already part of an unresolved conflict.
 */
export function contradicts(a: WithOdometer, b: WithOdometer): boolean {
  const [earlier, later] = [a, b]
    .map(({ session_timestamp, odometer_km }) => (
      { day: localDayNumber(session_timestamp), low: odometer_km, high: odometer_km }
    ))
    .sort((x, y) => x.day - y.day)
  return earlier.day === later.day
    ? Math.abs(later.low - earlier.low) > odometerDistanceLimit(0)
    : !compatible(earlier, later)
}

// Most histories need no repair. Check complete days in one pass before
// constructing candidates for histories with conflicts.
function consistent(rows: WithOdometer[]) {
  let previous: DailyRange | undefined
  let current: DailyRange | undefined
  for (const row of rows) {
    const day = localDayNumber(row.session_timestamp)
    if (!current || current.day !== day) {
      previous = current
      current = { day, low: row.odometer_km, high: row.odometer_km }
    } else {
      current.high = row.odometer_km
    }
    if (current.high - current.low > odometerDistanceLimit(0)) return false
    if (previous && !compatible(previous, current)) return false
  }
  return true
}

// For fixed daily extremes, omitting any odometer value between them could only
// shorten a consistent history. Thus each day contributes one contiguous span.
function daySpans(rows: WithOdometer[]) {
  const spans: Span[] = []
  for (const [start, first] of rows.entries()) {
    const day = localDayNumber(first.session_timestamp)
    const low = first.odometer_km
    for (let i = start; i < rows.length && localDayNumber(rows[i].session_timestamp) === day; i++) {
      const high = rows[i].odometer_km
      if (high - low > odometerDistanceLimit(0)) break
      spans.push({ day, low, high, start, size: i - start + 1 })
    }
  }
  return spans
}

// Order is transitive across distinct days, and the distance limit applies only
// between neighbouring retained days. Comparing adjacent spans checks both.
function bestChains(spans: Span[], backwards: boolean) {
  const lengths = spans.map(span => span.size)
  const counts = spans.map(() => 1n)
  const step = backwards ? -1 : 1
  const start = backwards ? spans.length - 1 : 0
  for (let i = start; spans[i]; i += step) {
    for (let j = start; j !== i; j += step) {
      const fits = backwards ? compatible(spans[i], spans[j]) : compatible(spans[j], spans[i])
      if (!fits) continue
      const length = lengths[j] + spans[i].size
      if (length > lengths[i]) {
        lengths[i] = length
        counts[i] = counts[j]
      } else if (length === lengths[i]) {
        counts[i] += counts[j]
      }
    }
  }
  return { lengths, counts }
}

/** Classifies all minimum repairs of sessions sorted by local day and odometer. */
export function checkDrivingOdometers(sessions: readonly ChargingSession[]) {
  const rows = sessions.filter(hasOdometer)
  const suspects = new Set<ChargingSession>()
  const ambiguous = new Set<ChargingSession>()
  if (consistent(rows)) return { suspects, ambiguous }
  const spans = daySpans(rows)
  const left = bestChains(spans, false)
  const longest = left.lengths.reduce((a, b) => Math.max(a, b), 0)

  const right = bestChains(spans, true)
  const total = left.counts.reduce((sum, count, i) => left.lengths[i] === longest ? sum + count : sum, 0n)
  const uses = rows.map(() => 0n)
  for (const [i, span] of spans.entries()) {
    if (left.lengths[i] + right.lengths[i] - span.size !== longest) continue
    const through = left.counts[i] * right.counts[i]
    for (let j = span.start; j < span.start + span.size; j++) uses[j] += through
  }
  // An unrelated tie must not suppress a period on which all repairs agree.
  rows.forEach((row, i) => {
    if (uses[i] === 0n) suspects.add(row)
    else if (uses[i] !== total) ambiguous.add(row)
  })
  return { suspects, ambiguous }
}
