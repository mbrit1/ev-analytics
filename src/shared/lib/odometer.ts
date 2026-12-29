/** The same-day plausibility check allows one day's travel. */
export function odometerDistanceLimit(daysApart: number): number {
  return 1500 * Math.max(1, Math.abs(daysApart))
}
