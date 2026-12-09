import { Slab } from '../../../shared/ui'
import {
  formatCtPerKwhAsEuroAmount,
  formatCurrency,
  formatKwh,
  formatMonthLabel,
} from '../../../shared/lib'
import type {
  OverallChargingPriceResult,
  TariffConflict,
} from '../model/overallChargingPrice'
import type { AnalyticsLayoutMode } from '../hooks/useAnalyticsLayoutMode'
import { OverallPriceInfoDisclosure } from './OverallPriceInfoDisclosure'

/** Props for the presentational lifetime Overall Price Floating Slab. */
export interface OverallPriceSlabProps {
  /** Complete calculation state supplied by the Analytics query composition. */
  result: OverallChargingPriceResult
  /** Prevents a previous calculation result from being shown while refreshing. */
  isLoading?: boolean
  /** Opens the established charging-session entry flow. */
  onAddSession: () => void
  /** Opens the established tariff-management flow for an overlap conflict. */
  onReviewTariffs: () => void
  /** Existing Analytics composition mode for the slab and disclosure. */
  layoutMode: AnalyticsLayoutMode
}

function formatConflictMonth(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number)
  return formatMonthLabel(year, monthNumber - 1)
}

function formatConflictDescription(conflict: TariffConflict): string {
  const [firstTariff, secondTariff] = conflict.tariffNames
  const providerQualifier = firstTariff === secondTariff
    ? ` for provider ${conflict.providerId}`
    : ''

  return `Tariff dates overlap for ${firstTariff} and ${secondTariff}${providerQualifier} in ${formatConflictMonth(conflict.month)}.`
}

/** Renders each trustworthy calculation state without deriving or fetching data. */
export function OverallPriceSlab({
  result,
  isLoading = false,
  onAddSession,
  onReviewTariffs,
  layoutMode,
}: OverallPriceSlabProps) {
  const isReady = !isLoading && result.status === 'ready'
  const compact = isReady && layoutMode === 'bottom-dock'
  const nonReadyMobile = !isReady && layoutMode === 'bottom-dock'
  const slabClasses = 'mx-auto w-full @container space-y-4 p-5 md:space-y-5 md:p-8 @min-[48rem]:p-6 motion-reduce:transition-none'
  const heading = (
    <div className={compact ? 'flex items-center justify-between gap-1' : 'flex items-center gap-1'}>
      <h2 className={compact
        ? 'text-xs font-bold uppercase tracking-wider text-slab-secondary wrap-anywhere'
        : `text-xs font-bold uppercase tracking-wider text-slab-secondary md:text-sm md:normal-case md:tracking-normal ${nonReadyMobile ? 'min-w-0 whitespace-normal wrap-anywhere' : 'min-w-0 whitespace-nowrap @max-[13rem]:whitespace-normal'}`}>
        Overall price
      </h2>
      <OverallPriceInfoDisclosure
        layoutMode={layoutMode}
        overallPriceCtPerKwh={isReady
          ? result.overallPriceCtPerKwh
          : undefined}
      />
    </div>
  )

  return (
    <Slab padding="none" className={layoutMode === 'sidebar' ? `${slabClasses} @max-[15rem]:p-4` : slabClasses} aria-busy={isLoading}>
      <div className={isReady && !compact
        ? 'space-y-4 md:space-y-5 @min-[48rem]:grid @min-[48rem]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)] @min-[48rem]:grid-rows-[44px_auto] @min-[48rem]:items-stretch @min-[48rem]:gap-x-4 @min-[48rem]:gap-y-2 @min-[48rem]:space-y-0'
        : compact ? 'space-y-2' : 'space-y-4 md:space-y-5'}>
        {heading}
        {isLoading ? (
          <div role="status" className="h-12 w-40 max-w-full animate-pulse rounded-xl bg-secondary/10 motion-reduce:animate-none">
            <span className="sr-only">Loading overall price</span>
          </div>
        ) : result.status === 'ready' ? (
          <div className={compact ? 'space-y-3' : 'space-y-6 @min-[48rem]:contents @min-[48rem]:space-y-0'}>
            <div className={compact ? 'space-y-2' : 'space-y-3 @min-[48rem]:col-start-1 @min-[48rem]:row-start-2'}>
              <p
                className={compact
                  ? 'analytics-metric-value text-[2.75rem] font-bold leading-none tracking-tight text-primary tabular-nums wrap-anywhere'
                  : 'analytics-metric-value flex flex-wrap items-baseline gap-x-1 gap-y-1 wrap-anywhere text-[2.75rem] font-bold leading-none tracking-tight text-primary tabular-nums md:text-[3.5rem] @min-[48rem]:!text-[2.5rem] @min-[48rem]:gap-2'}
              >
                <span aria-hidden="true" className="tabular-nums">{formatCtPerKwhAsEuroAmount(result.overallPriceCtPerKwh, 'de-DE')}</span>
                {compact && ' '}
                <span aria-hidden="true" className={`text-[0.625em] font-bold leading-none ${compact ? '' : 'whitespace-nowrap'}`}>€/kWh</span>
                <span className="sr-only">
                  Overall price: {formatCtPerKwhAsEuroAmount(result.overallPriceCtPerKwh, 'de-DE')} euros per kilowatt-hour
                </span>
              </p>
              <p className="text-sm leading-5 text-slab-secondary md:text-base md:leading-6">
                Effective price including applicable fixed costs
              </p>
            </div>
            <div className={compact
              ? 'grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-3 border-t border-slab-border/70 pt-3'
              : 'grid gap-5 border-t border-slab-border/70 pt-5 @min-[48rem]:col-start-2 @min-[48rem]:col-span-2 @min-[48rem]:row-span-2 @min-[48rem]:grid-cols-2 @min-[48rem]:grid-rows-subgrid @min-[48rem]:border-l @min-[48rem]:border-t-0 @min-[48rem]:gap-y-2 @min-[48rem]:py-0 @min-[48rem]:pl-5'}>
              <div className={compact ? 'space-y-1' : 'space-y-2 @min-[48rem]:space-y-0 @min-[48rem]:row-span-2 @min-[48rem]:grid @min-[48rem]:grid-rows-subgrid'}>
                <h3 className="text-sm font-semibold text-slab-secondary md:text-[0.9375rem] @min-[48rem]:row-start-1 @min-[48rem]:flex @min-[48rem]:items-center">
                  Billed energy
                </h3>
                <p
                  className={compact
                    ? 'analytics-metric-value text-[1.375rem] font-bold leading-tight tracking-tight text-primary tabular-nums wrap-anywhere'
                    : 'analytics-metric-value wrap-anywhere text-[2rem] font-bold leading-none tracking-tight text-primary tabular-nums md:text-[2.5rem] @min-[48rem]:row-start-2 @min-[48rem]:self-start @min-[48rem]:!text-[1.875rem]'}
                  aria-label={`Billed energy: ${formatKwh(result.billedEnergyKwh)} kilowatt-hours`}
                >
                  {formatKwh(result.billedEnergyKwh)} <span className={compact ? 'text-base' : 'text-lg leading-none md:text-xl'}>kWh</span>
                </p>
              </div>
              <div className={compact ? 'space-y-1' : 'space-y-2 @min-[48rem]:space-y-0 @min-[48rem]:row-span-2 @min-[48rem]:grid @min-[48rem]:grid-rows-subgrid'}>
                <h3 className="text-sm font-semibold text-slab-secondary md:text-[0.9375rem] @min-[48rem]:row-start-1 @min-[48rem]:flex @min-[48rem]:items-center">
                  Included spend
                </h3>
                <p
                  className={compact
                    ? 'analytics-metric-value text-[1.375rem] font-bold leading-tight tracking-tight text-primary tabular-nums wrap-anywhere'
                    : 'analytics-metric-value wrap-anywhere text-[2rem] font-bold leading-none tracking-tight text-primary tabular-nums md:text-[2.5rem] @min-[48rem]:row-start-2 @min-[48rem]:self-start @min-[48rem]:!text-[1.875rem]'}
                  aria-label={`Included spend: ${formatCurrency(result.includedSpendCents)}`}
                >
                  {formatCurrency(result.includedSpendCents)}
                </p>
              </div>
            </div>
          </div>
        ) : result.status === 'empty' ? (
          <div className="space-y-4">
            <div className="space-y-1">
              <p className="text-lg font-semibold text-primary">No charging sessions yet</p>
              <p className="text-sm leading-5 text-slab-secondary">
                Add a charging session to calculate your overall price.
              </p>
            </div>
            <button
              type="button"
              onClick={onAddSession}
              className="min-h-[44px] rounded-xl bg-accent px-4 py-2 font-bold text-white shadow-md shadow-accent/20 transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface motion-reduce:transition-none"
            >
              Add Session
            </button>
          </div>
        ) : result.reason === 'overlapping_paid_tariffs' ? (
          <div className="space-y-4">
            <div className="space-y-1">
              <p className="text-lg font-semibold text-primary">Overall price unavailable</p>
              <p className="text-sm leading-5 text-slab-secondary">
                {formatConflictDescription(result.conflicts[0])}
              </p>
              {result.conflicts.length > 1 && (
                <p className="text-sm font-semibold leading-5 text-slab-secondary">
                  and {result.conflicts.length - 1} more
                </p>
              )}
              <p className="text-sm leading-5 text-slab-secondary">
                Update their active dates to calculate overall price.
              </p>
            </div>
            <button
              type="button"
              onClick={onReviewTariffs}
              className="min-h-[44px] rounded-xl bg-accent px-4 py-2 font-bold text-white shadow-md shadow-accent/20 transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface motion-reduce:transition-none"
            >
              Review tariffs
            </button>
          </div>
        ) : (
          <div className="space-y-1">
            <p className="text-lg font-semibold text-primary">Overall price unavailable</p>
            <p className="text-sm leading-5 text-slab-secondary">
              {result.reason === 'invalid_billed_energy'
                ? 'One or more charging sessions has invalid provider-billed energy.'
                : 'Tariff history for one or more charging sessions is incomplete.'}
            </p>
          </div>
        )}
      </div>
    </Slab>
  )
}
