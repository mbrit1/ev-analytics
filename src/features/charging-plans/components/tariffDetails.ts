import * as z from 'zod';
import type { ChargingPlan } from '../../../infra/db';
import type { TariffVersionDetails } from '../model/tariffChanges';
import { formatTariffMoneyInput, tariffPriceFields, toTariffPriceInput, type TariffMoneyFormFields } from './tariffMoney';

/** Form fields for what one tariff version consists of besides its name and dates. */
export interface TariffDetailFormFields extends TariffMoneyFormFields {
  affiliation?: string;
  notes?: string;
}

/** Validation for {@link TariffDetailFormFields}. */
export const tariffDetailFields = {
  ...tariffPriceFields,
  affiliation: z.string().optional(),
  notes: z.string().optional(),
};

/** Fills the fields from a version. An unavailable price stays empty; a missing fee is zero. */
export function toTariffDetailFormFields(version: Partial<ChargingPlan> = {}): Required<TariffDetailFormFields> {
  return {
    ac_price: formatTariffMoneyInput(version.ac_price_per_kwh),
    dc_price: formatTariffMoneyInput(version.dc_price_per_kwh),
    roaming_ac_price: formatTariffMoneyInput(version.roaming_ac_price_per_kwh),
    roaming_dc_price: formatTariffMoneyInput(version.roaming_dc_price_per_kwh),
    monthly_base_fee: formatTariffMoneyInput(version.monthly_base_fee ?? 0),
    session_fee: formatTariffMoneyInput(version.session_fee ?? 0),
    affiliation: typeof version.affiliation === 'string' ? version.affiliation : '',
    notes: version.notes ?? '',
  };
}

/** Whether a stored affiliation is an object, which the text field cannot show or change. */
export function isStructuredAffiliation(affiliation: ChargingPlan['affiliation']): boolean {
  return affiliation != null && typeof affiliation !== 'string';
}

/** Reads the entered details. Emptied fields are cleared, a structured affiliation is kept. */
export function toTariffVersionDetails(
  values: TariffDetailFormFields,
  storedAffiliation?: ChargingPlan['affiliation'],
): TariffVersionDetails {
  return {
    prices: toTariffPriceInput(values),
    affiliation: isStructuredAffiliation(storedAffiliation) ? storedAffiliation : values.affiliation || undefined,
    notes: values.notes || undefined,
  };
}
