import type { ChargingPlan } from '../../../infra/db';

type ChargingType = 'AC' | 'DC';
type PricingMode = 'standard' | 'roaming';

/** Form value that names one combination of charging type and pricing mode. */
export type ChargingRateValue = `${ChargingType}_${PricingMode}`;

/** One rate a charging plan can price. */
export interface ChargingRate {
  label: string;
  value: ChargingRateValue;
  chargingType: ChargingType;
  pricingMode: PricingMode;
}

/** All rates in picker order. The first priced one is a version's default. */
export const chargingRates: readonly ChargingRate[] = [
  { label: 'Domestic AC', value: 'AC_standard', chargingType: 'AC', pricingMode: 'standard' },
  { label: 'Roaming AC', value: 'AC_roaming', chargingType: 'AC', pricingMode: 'roaming' },
  { label: 'Domestic DC', value: 'DC_standard', chargingType: 'DC', pricingMode: 'standard' },
  { label: 'Roaming DC', value: 'DC_roaming', chargingType: 'DC', pricingMode: 'roaming' },
];

// The only place that says which tariff price belongs to which rate.
const priceFields = {
  AC_standard: 'ac_price_per_kwh',
  AC_roaming: 'roaming_ac_price_per_kwh',
  DC_standard: 'dc_price_per_kwh',
  DC_roaming: 'roaming_dc_price_per_kwh',
} as const satisfies Record<ChargingRateValue, keyof ChargingPlan>;

/** Builds the form value for a charging type and pricing mode. */
export function toChargingRateValue(chargingType: ChargingType, pricingMode: PricingMode): ChargingRateValue {
  return `${chargingType}_${pricingMode}`;
}

/** Resolves a form value, falling back to the first rate. */
export function parseChargingRateValue(value: string): ChargingRate {
  return chargingRates.find((rate) => rate.value === value) ?? chargingRates[0];
}

/**
 * Price per kWh in cents of one rate, or null when the version does not offer it.
 * Zero is a price.
 */
export function getRatePrice(
  version: ChargingPlan,
  chargingType: ChargingType,
  pricingMode: PricingMode,
): number | null {
  return version[priceFields[toChargingRateValue(chargingType, pricingMode)]] ?? null;
}

/** The rates a version has a price for, in picker order. */
export function listPricedRates(version: ChargingPlan): Array<ChargingRate & { price: number }> {
  return chargingRates.flatMap((rate) => {
    const price = getRatePrice(version, rate.chargingType, rate.pricingMode);
    return price == null ? [] : [{ ...rate, price }];
  });
}

/** The rate and price in cents that a receipt was recorded with. */
export interface RecordedRate {
  value: ChargingRateValue;
  price: number;
}
