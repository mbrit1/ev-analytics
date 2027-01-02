import type { ChargingRateValue } from './chargingRates';

/** The user action whose pricing result still needs to be announced. */
export type PricingFeedback =
  | { kind: 'recent'; fallback: 'tariff' | 'rate' | null }
  | { kind: 'date'; providerName: string; previousPlanId: string | undefined; previousPricing: string }
  | { kind: 'tariff'; previousRate: ChargingRateValue };

/** Pricing the form currently shows. */
export interface ShownPricing {
  providerName: string | undefined;
  /** Tariff version that applies, or undefined when only the recorded rate is left. */
  planId: string | undefined;
  rate: ChargingRateValue;
  /** Sentence fragment naming provider, plan and rate, or empty while incomplete. */
  appliedPricing: string;
  noEligibleProvider: boolean;
}

/** Words the pricing announcement, or an empty string when nothing needs saying. */
export function describePricingFeedback(
  feedback: PricingFeedback,
  { providerName, planId, rate, appliedPricing, noEligibleProvider }: ShownPricing,
): string {
  if (feedback.kind === 'recent') {
    const prefix = feedback.fallback === 'tariff'
      ? 'The last tariff does not apply on this date. '
      : feedback.fallback === 'rate' ? 'The last charging rate has no price for this tariff. ' : '';
    return prefix + (appliedPricing
      ? `Selected ${appliedPricing}`
      : providerName ? `Choose a plan for ${providerName}.` : '');
  }

  if (feedback.kind === 'tariff') {
    return appliedPricing && rate !== feedback.previousRate ? `Charging rate changed: ${appliedPricing}` : '';
  }

  if (!providerName) {
    return noEligibleProvider
      ? 'No providers have a tariff for this date.'
      : `${feedback.providerName} has no tariff for this date. Choose a provider.`;
  }
  if (!planId && !appliedPricing) return `Choose a plan for ${providerName} that applies on this date.`;
  // The same tariff version can show another price when a date leaves or returns to the receipt.
  const hasChanged = planId !== feedback.previousPlanId || appliedPricing !== feedback.previousPricing;
  return hasChanged && appliedPricing ? `Pricing for this date: ${appliedPricing}` : '';
}
