import { formatCtPerKwh } from '../../../shared/lib'
import type { AnalyticsLayoutMode } from '../hooks/useAnalyticsLayoutMode'
import { AnalyticsInfoDisclosure } from './AnalyticsInfoDisclosure'

const OVERALL_PRICE_EXPLANATION = 'Overall price is included spend divided by provider-billed energy across all recorded sessions. Included spend adds applicable fixed tariff fees to recorded session charges. Fixed fees count only in months when the tariff was used and are prorated for its active days. The current month is calculated through today. Battery-added energy is not included.'

/** Props for the adaptive Overall Price calculation disclosure. */
export interface OverallPriceInfoDisclosureProps {
  /** Existing Analytics composition mode selects a popover or bottom sheet. */
  layoutMode: AnalyticsLayoutMode
  /** Ready calculation rate retained at disclosure precision. */
  overallPriceCtPerKwh?: number
}

/** Explains the lifetime Overall Price calculation without leaving Analytics. */
export function OverallPriceInfoDisclosure({ layoutMode, overallPriceCtPerKwh }: OverallPriceInfoDisclosureProps) {
  const additionalContent = overallPriceCtPerKwh === undefined
    ? undefined
    : <p className="mt-2">Higher-precision price: {formatCtPerKwh(overallPriceCtPerKwh, 'de-DE')}</p>

  return (
    <AnalyticsInfoDisclosure
      layoutMode={layoutMode}
      heading="How overall price is calculated"
      explanation={OVERALL_PRICE_EXPLANATION}
      closeLabel="Close overall price information"
      dismissLabel="Dismiss overall price information"
      triggerKey="overall-price"
      additionalContent={additionalContent}
    />
  )
}
