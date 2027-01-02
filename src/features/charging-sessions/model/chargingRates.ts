import type { ChargingPlan } from '../../../infra/db';
import { formatCurrency } from '../../../shared/lib/utils';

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
  getPrice: (plan: ChargingPlan) => number | null | undefined;
}

// The order decides which priced rate is the default.
const chargingRates: readonly ChargingRate[] = [
  { label: 'Domestic AC', value: 'AC_standard', chargingType: 'AC', pricingMode: 'standard', getPrice: (plan) => plan.ac_price_per_kwh },
  { label: 'Roaming AC', value: 'AC_roaming', chargingType: 'AC', pricingMode: 'roaming', getPrice: (plan) => plan.roaming_ac_price_per_kwh },
  { label: 'Domestic DC', value: 'DC_standard', chargingType: 'DC', pricingMode: 'standard', getPrice: (plan) => plan.dc_price_per_kwh },
  { label: 'Roaming DC', value: 'DC_roaming', chargingType: 'DC', pricingMode: 'roaming', getPrice: (plan) => plan.roaming_dc_price_per_kwh },
];

/** Builds the form value for a charging type and pricing mode. */
export function toChargingRateValue(chargingType: ChargingType, pricingMode: PricingMode): ChargingRateValue {
  return `${chargingType}_${pricingMode}`;
}

/** Resolves a form value, falling back to the first rate. */
export function parseChargingRateValue(value: string): ChargingRate {
  return chargingRates.find((rate) => rate.value === value) ?? chargingRates[0];
}

/** The default rate of a plan: the first one it has a price for. */
export function findFirstPricedRate(plan: ChargingPlan): ChargingRate | undefined {
  return chargingRates.find((rate) => rate.getPrice(plan) != null);
}

/** The rate and price in cents that a receipt was recorded with. */
export interface RecordedRate {
  value: ChargingRateValue;
  price: number;
}

/**
 * Choices for the rates a plan has a price for. The recorded rate is always
 * offered at its recorded price, and marked when the plan prices it differently.
 */
export function buildChargingRateOptions(plan?: ChargingPlan, recorded?: RecordedRate): Array<{
  label: string;
  secondaryLabel: string;
  value: ChargingRateValue;
}> {
  return chargingRates.flatMap((rate) => {
    const planPrice = plan && rate.getPrice(plan);
    const recordedPrice = recorded?.value === rate.value ? recorded.price : undefined;
    const price = recordedPrice ?? planPrice;
    if (price == null) {
      return [];
    }

    const marker = recordedPrice != null && recordedPrice !== planPrice ? ' recorded' : '';
    return [{
      label: rate.label,
      secondaryLabel: `${formatCurrency(price)}/kWh${marker}`,
      value: rate.value,
    }];
  });
}
