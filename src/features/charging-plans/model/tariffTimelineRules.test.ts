import { describe, expect, it } from 'vitest';
import type { ChargingPlan } from '../../../infra/db';
import { getNewVersionStartRange, isNamingVersion } from './tariffTimelineRules';

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`);
const today = utc('2026-08-16');

const buildVersion = (id: string, from: string, to: string | null = null): ChargingPlan => ({
  id, user_id: 'user-1', provider_id: 'provider-1', name: 'Lidl', valid_from: utc(from), valid_to: to ? utc(to) : null,
  ac_price_per_kwh: 49, monthly_base_fee: 0, session_fee: 0, created_at: utc('2026-01-01'), updated_at: utc('2026-01-01'),
});

/** What the tariff editor offers for a timeline; the refusals are covered with the tariff changes. */
describe('tariff timeline rules for the editor', () => {
  it.each<[string, ChargingPlan[], { first: Date; last: Date | null } | null]>([
    ['open-ended current prices', [buildVersion('a', '2026-01-01')], { first: utc('2026-08-17'), last: null }],
    [
      'upcoming prices with an end',
      [buildVersion('b', '2026-09-01', '2026-10-01'), buildVersion('a', '2026-01-01', '2026-09-01')],
      { first: utc('2026-09-02'), last: utc('2026-09-30') },
    ],
    ['prices that end tomorrow', [buildVersion('a', '2026-01-01', '2026-08-18')], { first: utc('2026-08-17'), last: utc('2026-08-17') }],
    ['prices that end today', [buildVersion('a', '2026-01-01', '2026-08-17')], null],
    ['upcoming prices for one day', [buildVersion('a', '2026-09-01', '2026-09-02')], null],
  ])('finds the possible first days after %s', (_case, versions, expected) => {
    // Act and Assert: Both limits are days on which the prices can start.
    expect(getNewVersionStartRange(versions, today)).toEqual(expected);
  });

  it.each<[string, ChargingPlan[], string]>([
    ['its current prices', [buildVersion('past', '2026-01-01', '2026-03-01'), buildVersion('current', '2026-03-01', '2026-09-01'), buildVersion('next', '2026-09-01')], 'current'],
    ['its first upcoming prices without current ones', [buildVersion('later', '2026-10-01'), buildVersion('next', '2026-09-01', '2026-10-01'), buildVersion('past', '2026-01-01', '2026-03-01')], 'next'],
  ])('names a tariff from %s', (_case, versions, expected) => {
    // Act: Ask every version.
    const naming = versions.filter(({ id }) => isNamingVersion(versions, id, today)).map(({ id }) => id);

    // Assert: Exactly one of them can rename the tariff.
    expect(naming).toEqual([expected]);
  });
});
