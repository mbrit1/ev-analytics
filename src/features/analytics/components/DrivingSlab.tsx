import { useId } from 'react'
import { formatCentsToDecimal, formatCurrency } from '../../../shared/lib'
import { Slab } from '../../../shared/ui'
import type { AnalyticsLayoutMode } from '../hooks/useAnalyticsLayoutMode'
import type { DrivingResult } from '../model/driving'
import { AnalyticsInfoDisclosure } from './AnalyticsInfoDisclosure'

/** Resolved driving windows share the charging summary's owner and selection. */
export interface DrivingSlabProps {
  driving: { selected: DrivingResult; previous: DrivingResult } | null
  layoutMode: AnalyticsLayoutMode
  error: unknown
  onReviewSession: (id: string) => void
}

const reasons = {
  readings: 'Add odometer and start SoC to at least two sessions',
  distance: 'Not enough distance yet',
  calibration: 'Add start and end SoC to more sessions',
  charges: 'Some sessions have no valid energy or cost',
  battery: 'Battery gained more than was charged. Check start SoC and missing charges',
  ambiguous: 'Check the odometer values of these sessions',
}

const kilometres = new Intl.NumberFormat('de-DE')
const consumption = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })
const fullDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

function difference(current: number | null, previous: number | null, cost: boolean) {
  if (current === null || previous === null) return null
  // Remove binary subtraction noise (20.15 − 20.10 falls just below 0.05)
  // without comparing the two rounded display values.
  const delta = Number((current - previous).toFixed(10))
  const sign = Math.abs(delta) < (cost ? 0.5 : 0.05) ? '' : delta < 0 ? '−' : '+'
  return sign + (cost ? formatCurrency(Math.abs(delta)) : consumption.format(Math.abs(delta)) + ' kWh')
}

function DrivingValues({ selected, previous, mobile }: {
  selected: Extract<DrivingResult, { status: 'ready' }>
  previous: DrivingResult
  mobile: boolean
}) {
  const { firstDate, lastDate, distanceKm, centsPer100Km, kwhPer100Km } = selected
  const prior = previous.status === 'ready' ? previous : null
  const sameYear = firstDate.getFullYear() === lastDate.getFullYear()
  const metrics = [
    {
      label: 'Driving cost incl. base fees', unit: '€ / 100 km',
      value: centsPer100Km === null ? null : formatCentsToDecimal(centsPer100Km),
      delta: difference(centsPer100Km, prior?.centsPer100Km ?? null, true),
      size: mobile ? 'text-[2.75rem]' : 'text-5xl',
    },
    {
      label: 'Consumption', unit: 'kWh / 100 km', value: consumption.format(kwhPer100Km),
      delta: difference(kwhPer100Km, prior?.kwhPer100Km ?? null, false),
      size: mobile ? 'text-2xl' : 'text-4xl',
    },
  ]
  return (
    <>
      <dl className={mobile ? 'grid gap-2' : 'grid gap-5 @min-[36rem]/driving:grid-cols-2'}>
        {metrics.map(({ label, value, unit, delta, size }, index) => (
          <div className="min-w-0" key={label}>
            <dt className={mobile && index === 1 ? 'sr-only' : 'mb-1 font-medium'}>{label}</dt>
            <dd className={mobile ? 'flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1' : 'space-y-1'}>
              {value === null ? <p className="font-semibold text-primary">Base fee unavailable</p> : (
                <p className="flex min-w-0 flex-wrap content-end items-baseline gap-x-2 gap-y-1 font-semibold md:@min-[36rem]/driving:min-h-[3.75rem] text-primary tabular-nums">
                  <span className={`min-w-0 font-bold leading-[1.12] tracking-tight ${size}`}>{value}</span>{' '}
                  <span className="text-base">{unit}</span>
                </p>
              )}
              {delta !== null && (
                <p className="tabular-nums">
                  {delta} <span className={mobile ? 'sr-only' : ''}>vs previous period</span>
                </p>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {mobile && metrics.some(metric => metric.delta !== null) && (
        <p aria-hidden="true" className="mt-1 text-right text-xs">vs previous period</p>
      )}
      <p className="mt-3 border-t border-slab-border pt-3">
        Based on <span className="inline-block">{kilometres.format(distanceKm)} km</span> from{' '}
        <span className="inline-block">{(sameYear ? date : fullDate).format(firstDate)}</span> to{' '}
        <span className="inline-block">{(mobile && sameYear ? date : fullDate).format(lastDate)}</span>
      </p>
    </>
  )
}

function ReadingWarnings({ result, previous, listed = [], onReviewSession }: {
  result: DrivingResult
  previous?: boolean
  /** Conflicts already shown for the selected period. */
  listed?: DrivingResult['ambiguous']
  onReviewSession: DrivingSlabProps['onReviewSession']
}) {
  const count = result.suspects.length
  const groups = [
    { rows: result.suspects, label: count === 1 ? '1 odometer value looks wrong' : `${count} odometer values look wrong` },
    { rows: result.ambiguous.filter(({ id }) => !listed.some(other => other.id === id)), label: reasons.ambiguous },
  ].filter(group => group.rows.length > 0)
  if (!groups.length) return null
  return (
    <div className="mt-3 space-y-2 border-t border-slab-border pt-3">
      {previous && <p className="font-semibold text-primary">Previous period</p>}
      {groups.map(({ label, rows }) => (
        <div key={label}>
          <p>{label}</p>
          <ul aria-label={label}>
            {rows.map(session => (
              <li key={session.id}>
                <button
                  type="button"
                  onClick={() => onReviewSession(session.id)}
                  className="min-h-[44px] min-w-[44px] max-w-full rounded-lg py-2 text-left font-semibold text-accent-text underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-md:scroll-mb-[var(--mobile-content-clearance-dock-only)]"
                >
                  Review {kilometres.format(session.odometer_km)} km · {fullDate.format(session.session_timestamp)} · {session.provider_name_snapshot}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

/** Leads the selected period with fee-inclusive driving cost and corrected consumption. */
export function DrivingSlab({ driving, layoutMode, error, onReviewSession }: DrivingSlabProps) {
  const heading = useId()
  const mobile = layoutMode === 'bottom-dock'
  let values
  if (error != null) {
    values = <p>Driving data unavailable.</p>
  } else if (!driving) {
    values = <p aria-busy="true">Loading driving data…</p>
  } else if (driving.selected.status === 'ready') {
    values = <DrivingValues selected={driving.selected} previous={driving.previous} mobile={mobile} />
  } else if (!driving.selected.ambiguous.length) {
    values = <p>{reasons[driving.selected.reason]}</p>
  }
  return (
    <section aria-labelledby={heading}>
      <Slab padding="none" className="@container/driving wrap-anywhere px-[20px] py-4 text-sm text-slab-secondary md:px-8 md:py-6">
        <div className={`-mt-2 mb-1 flex items-center gap-1 ${mobile ? '' : 'justify-between'}`}>
          <h2 id={heading} className="font-semibold text-primary">Driving</h2>
          <AnalyticsInfoDisclosure
            layoutMode={layoutMode}
            heading="Driving calculations"
            explanation="We count charges from the first reading up to, but excluding, the last. We add energy used from the battery or subtract energy left over, at the average price per billed kWh. Driving cost includes base fees for both dates and the days between them."
            additionalContent={
              <div className="mt-2 space-y-2 text-slab-secondary">
                <p>Log every charge, including charging at home and free charging. The app cannot detect missing charges.</p>
                <p>
                  Two sessions need an odometer and start SoC at least 500 km apart. We use the median billed kWh per
                  percentage point from at least five charges that gained 30 points or more.
                </p>
              </div>
            }
            closeLabel="Close driving information"
            dismissLabel="Dismiss driving information"
            triggerKey="driving"
          />
        </div>
        {values}
        {error == null && driving && (
          <>
            <ReadingWarnings result={driving.selected} onReviewSession={onReviewSession} />
            <ReadingWarnings
              result={driving.previous}
              previous
              listed={driving.selected.ambiguous}
              onReviewSession={onReviewSession}
            />
          </>
        )}
      </Slab>
    </section>
  )
}
