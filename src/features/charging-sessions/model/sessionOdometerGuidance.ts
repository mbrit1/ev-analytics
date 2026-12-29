import type { ChargingSession } from '../../../infra/db';
import { odometerDistanceLimit } from '../../../shared/lib/odometer';

const MILLISECONDS_PER_DAY = 86_400_000;
const kilometres = new Intl.NumberFormat('de-DE');
const readingDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

interface Reading {
  km: number;
  date: Date;
  daysFromSession: number;
}

function describeReading(reading: Reading): string {
  return `${kilometres.format(reading.km)} km on ${readingDate.format(reading.date)}`;
}

/** The nearer reading wins; on one day, the one the value misses by more. */
function isStrongerConflict(reading: Reading, current: Reading | undefined, odometerKm: number): boolean {
  if (!current) return true;
  const daysCloser = Math.abs(current.daysFromSession) - Math.abs(reading.daysFromSession);
  return daysCloser > 0 || (daysCloser === 0 && Math.abs(odometerKm - reading.km) > Math.abs(odometerKm - current.km));
}

/** Finds an earlier local reading and the advisory messages for the selected session day. */
export function getSessionOdometerGuidance(
  sessions: readonly ChargingSession[],
  sessionDate: Date,
  odometerInput: string,
  editId?: string,
): { previous?: string; warnings?: string[] } {
  const sessionDay = Math.floor(sessionDate.getTime() / MILLISECONDS_PER_DAY);
  if (!Number.isFinite(sessionDay)) return {};

  const odometerKm = /^\d+$/.test(odometerInput) ? Number(odometerInput) : NaN;
  let previous: Reading | undefined;
  let closest: Reading | undefined;
  // Readings the value contradicts: one from an earlier day, one from a later day.
  let higherBefore: Reading | undefined;
  let lowerAfter: Reading | undefined;

  for (const session of sessions) {
    const { id, session_timestamp: date, odometer_km: km } = session;
    if (id === editId || km == null || !Number.isSafeInteger(km) || km < 0) continue;
    const daysFromSession = Math.floor(date.getTime() / MILLISECONDS_PER_DAY) - sessionDay;
    if (!Number.isFinite(daysFromSession)) continue;

    const reading = { km, date, daysFromSession };
    // An odometer only rises, so a day's highest reading is its latest one.
    if (daysFromSession < 0 && (!previous || daysFromSession > previous.daysFromSession
      || (daysFromSession === previous.daysFromSession && km > previous.km))) {
      previous = reading;
    }

    if (!Number.isSafeInteger(odometerKm)) continue;
    if (isStrongerConflict(reading, closest, odometerKm)) closest = reading;

    // Same-day sessions have no known order.
    if (daysFromSession < 0 && odometerKm < km && isStrongerConflict(reading, higherBefore, odometerKm)) {
      higherBefore = reading;
    }
    if (daysFromSession > 0 && odometerKm > km && isStrongerConflict(reading, lowerAfter, odometerKm)) {
      lowerAfter = reading;
    }
  }

  const warnings: string[] = [];
  if (higherBefore) warnings.push(`Lower than ${describeReading(higherBefore)}.`);
  if (lowerAfter) warnings.push(`Higher than ${describeReading(lowerAfter)}.`);

  // A reading already named above is not named a second time.
  if (closest && closest !== higherBefore && closest !== lowerAfter
    && Math.abs(odometerKm - closest.km) > odometerDistanceLimit(closest.daysFromSession)) {
    const difference = odometerKm - closest.km;
    const direction = difference > 0 ? 'more' : 'less';
    warnings.push(`${kilometres.format(Math.abs(difference))} km ${direction} than ${describeReading(closest)}. Is this right?`);
  }

  return {
    ...(previous && { previous: describeReading(previous) }),
    ...(warnings.length > 0 && { warnings }),
  };
}
