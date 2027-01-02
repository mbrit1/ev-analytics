import type { ChargingPlan } from '../../../infra/db';
import { formatCurrency } from '../../../shared/lib/utils';
import {
  chargingRates,
  listPricedRates,
  type ChargingRateValue,
  type RecordedRate,
} from '../model/chargingRates';

/**
 * Choices for the rates a plan has a price for. The recorded rate is always
 * offered at its recorded price, and marked when the plan prices it differently.
 */
export function buildChargingRateOptions(plan?: ChargingPlan, recorded?: RecordedRate): Array<{
  label: string;
  secondaryLabel: string;
  value: ChargingRateValue;
}> {
  const pricedRates = plan ? listPricedRates(plan) : [];

  return chargingRates.flatMap((rate) => {
    const planPrice = pricedRates.find((priced) => priced.value === rate.value)?.price;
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
