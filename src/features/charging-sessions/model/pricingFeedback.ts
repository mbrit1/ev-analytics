/** The user action whose pricing result still needs to be announced. */
export type PricingFeedback =
  | { kind: 'recent'; fallback: 'tariff' | 'rate' | null }
  | { kind: 'date'; providerName: string; previousPlanId: string | undefined };

/** Pricing the form currently shows. */
export interface ShownPricing {
  providerName: string | undefined;
  planId: string | undefined;
  /** Sentence fragment naming provider, plan and rate, or empty while incomplete. */
  appliedPricing: string;
  noEligibleProvider: boolean;
}

/** Words the pricing announcement, or an empty string when nothing needs saying. */
export function describePricingFeedback(
  feedback: PricingFeedback,
  { providerName, planId, appliedPricing, noEligibleProvider }: ShownPricing,
): string {
  if (feedback.kind === 'recent') {
    const prefix = feedback.fallback === 'tariff'
      ? 'The last tariff does not apply on this date. '
      : feedback.fallback === 'rate' ? 'The last charging rate has no price for this tariff. ' : '';
    return prefix + (appliedPricing
      ? `Selected ${appliedPricing}`
      : providerName ? `Choose a plan for ${providerName}.` : '');
  }

  if (!providerName) {
    return noEligibleProvider
      ? 'No providers have a tariff for this date.'
      : `${feedback.providerName} has no tariff for this date. Choose a provider.`;
  }
  if (!planId) return `Choose a plan for ${providerName} that applies on this date.`;
  if (planId !== feedback.previousPlanId && appliedPricing) return `Pricing for this date: ${appliedPricing}`;
  return '';
}
