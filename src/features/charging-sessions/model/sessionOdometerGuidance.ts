import type { ChargingSession } from '../../../infra/db';

const MILLISECONDS_PER_DAY = 86_400_000;
const MAX_KILOMETRES_PER_DAY = 1500;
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

/** Finds an earlier local reading and one advisory message for the selected session day. */
export function getSessionOdometerGuidance(
  sessions: readonly ChargingSession[],
  sessionDate: Date,
  odometerInput: string,
  editId?: string,
): { previous?: string; warning?: string } {
  const sessionDay = Math.floor(sessionDate.getTime() / MILLISECONDS_PER_DAY);
  if (!Number.isFinite(sessionDay)) return {};

  const odometerKm = /^\d+$/.test(odometerInput) ? Number(odometerInput) : NaN;
  let previous: Reading | undefined;
  let closest: Reading | undefined;
  let directionalWarning: Reading | undefined;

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
    const daysAway = Math.abs(daysFromSession);
    const difference = odometerKm - km;
    if (!closest || daysAway < Math.abs(closest.daysFromSession)
      || (daysAway === Math.abs(closest.daysFromSession) && Math.abs(difference) > Math.abs(odometerKm - closest.km))) {
      closest = reading;
    }

    // Same-day sessions have no known order.
    const disagreesWithOrder = (daysFromSession < 0 && difference < 0)
      || (daysFromSession > 0 && difference > 0);
    if (disagreesWithOrder && (!directionalWarning || daysAway < Math.abs(directionalWarning.daysFromSession))) {
      directionalWarning = reading;
    }
  }

  const result: { previous?: string; warning?: string } = {};
  if (previous) result.previous = describeReading(previous);

  const distanceWarning = closest
    && Math.abs(odometerKm - closest.km) > MAX_KILOMETRES_PER_DAY * Math.max(1, Math.abs(closest.daysFromSession))
    ? closest
    : undefined;
  if (directionalWarning && (!distanceWarning
    || Math.abs(directionalWarning.daysFromSession) <= Math.abs(distanceWarning.daysFromSession))) {
    const direction = directionalWarning.daysFromSession < 0 ? 'Lower' : 'Higher';
    result.warning = `${direction} than ${describeReading(directionalWarning)}.`;
  } else if (distanceWarning) {
    const difference = odometerKm - distanceWarning.km;
    const direction = difference > 0 ? 'more' : 'less';
    result.warning = `${kilometres.format(Math.abs(difference))} km ${direction} than ${describeReading(distanceWarning)}. Is this right?`;
  }

  return result;
}
