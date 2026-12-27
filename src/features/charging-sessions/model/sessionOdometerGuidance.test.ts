import { describe, expect, it } from 'vitest';
import type { ChargingSession } from '../../../infra/db';
import { getSessionOdometerGuidance } from './sessionOdometerGuidance';

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const reading = (id: string, date: string, odometer_km?: number) =>
  ({ id, session_timestamp: day(date), odometer_km }) as ChargingSession;

/** Odometer guidance compares a typed reading with the other stored readings by UTC day. */
describe('getSessionOdometerGuidance', () => {
  it.each([
    [[41500, 41000]],
    [[41000, 41500]],
  ])('names the highest reading of the latest earlier day, stored as %j', kilometres => {
    // Arrange: same-day sessions have no recorded order.
    const sessions = kilometres.map((km, index) => reading(`same-day-${index}`, '2026-08-09', km));

    // Act
    const result = getSessionOdometerGuidance(sessions, day('2026-08-10'), '');

    // Assert
    expect(result.previous).toBe('41.500 km on 9 Aug 2026');
  });

  it('prefers a later day over a higher reading from an older day', () => {
    // Arrange
    const sessions = [reading('old', '2026-08-01', 50000), reading('new', '2026-08-09', 41000)];

    // Act
    const result = getSessionOdometerGuidance(sessions, day('2026-08-10'), '');

    // Assert
    expect(result.previous).toBe('41.000 km on 9 Aug 2026');
  });

  it.each([
    ['44500', undefined],
    ['44501', '4.501 km more than 40.000 km on 7 Aug 2026. Is this right?'],
  ])('allows 1.500 km per day of distance for %s', (entered, warning) => {
    // Arrange: three days separate the two readings.
    const sessions = [reading('earlier', '2026-08-07', 40000)];

    // Act
    const result = getSessionOdometerGuidance(sessions, day('2026-08-10'), entered);

    // Assert
    expect(result.warning).toBe(warning);
  });

  it('ignores the edited session and sessions without a reading', () => {
    // Arrange
    const sessions = [reading('edited', '2026-08-09', 90000), reading('blank', '2026-08-09')];

    // Act
    const result = getSessionOdometerGuidance(sessions, day('2026-08-10'), '41000', 'edited');

    // Assert
    expect(result).toEqual({});
  });
});
