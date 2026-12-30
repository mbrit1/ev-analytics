/** A missing or malformed odometer value is unavailable, never zero. */
export function isValidOdometer(km: number | null | undefined): km is number {
  return km != null && Number.isSafeInteger(km) && km >= 0
}

/** The same-day plausibility check allows one day's travel. */
export function odometerDistanceLimit(daysApart: number): number {
  return 1500 * Math.max(1, Math.abs(daysApart))
}
