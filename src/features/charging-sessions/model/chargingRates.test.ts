import { describe, expect, it } from 'vitest';
import type { ChargingPlan } from '../../../infra/db';
import { getRatePrice, listPricedRates } from './chargingRates';

const version: ChargingPlan = {
  id: 'version',
  user_id: 'user-1',
  provider_id: 'provider-1',
  name: 'Tariff',
  valid_from: new Date('2026-01-01T00:00:00.000Z'),
  valid_to: null,
  ac_price_per_kwh: 41,
  dc_price_per_kwh: 52,
  roaming_ac_price_per_kwh: 63,
  roaming_dc_price_per_kwh: 74,
  monthly_base_fee: 0,
  session_fee: 0,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  updated_at: new Date('2026-01-01T00:00:00.000Z'),
};

/**
 * Test suite for the charging rates of a tariff version.
 *
 * Covers which price belongs to each rate, their order, and the difference
 * between a free rate and an unavailable one.
 */
describe('chargingRates', () => {
  it.each([
    { chargingType: 'AC', pricingMode: 'standard', price: 41 },
    { chargingType: 'DC', pricingMode: 'standard', price: 52 },
    { chargingType: 'AC', pricingMode: 'roaming', price: 63 },
    { chargingType: 'DC', pricingMode: 'roaming', price: 74 },
  ] as const)('prices $pricingMode $chargingType', ({ chargingType, pricingMode, price }) => {
    // Arrange: every rate of the version has a distinct price.

    // Act
    const result = getRatePrice(version, chargingType, pricingMode);

    // Assert
    expect(result).toBe(price);
  });

  it('lists the priced rates in picker order, domestic AC first', () => {
    // Arrange: every rate of the version has a price.

    // Act
    const rates = listPricedRates(version);

    // Assert
    expect(rates.map(({ label, value, price }) => [label, value, price])).toEqual([
      ['Domestic AC', 'AC_standard', 41],
      ['Roaming AC', 'AC_roaming', 63],
      ['Domestic DC', 'DC_standard', 52],
      ['Roaming DC', 'DC_roaming', 74],
    ]);
  });

  it.each([
    { state: 'null', price: null },
    { state: 'undefined', price: undefined },
  ])('treats a $state price as unavailable and moves the default on', ({ price }) => {
    // Arrange: stored rows can hold null although the type omits it.
    const unpriced = { ...version, ac_price_per_kwh: price as number | undefined };

    // Act
    const result = getRatePrice(unpriced, 'AC', 'standard');
    const [first] = listPricedRates(unpriced);

    // Assert
    expect(result).toBeNull();
    expect(first.value).toBe('AC_roaming');
  });

  it('keeps a rate priced at zero available', () => {
    // Arrange
    const free = { ...version, ac_price_per_kwh: 0 };

    // Act
    const result = getRatePrice(free, 'AC', 'standard');
    const [first] = listPricedRates(free);

    // Assert
    expect(result).toBe(0);
    expect(first).toMatchObject({ value: 'AC_standard', price: 0 });
  });
});
