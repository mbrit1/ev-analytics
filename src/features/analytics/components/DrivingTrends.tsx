import { useId, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { formatCentsToDecimal } from '../../../shared/lib'
import { Slab } from '../../../shared/ui'
import type { AnalyticsLayoutMode } from '../hooks/useAnalyticsLayoutMode'
import type { DrivingMonth } from '../model/driving'
import { AnalyticsInfoDisclosure } from './AnalyticsInfoDisclosure'
import { ReadingWarnings } from './DrivingSlab'
import { DrivingTrendChart } from './DrivingTrendChart'
import { consumption, reasons } from './drivingLabels'

const full = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' })
const short = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric' })
const monthName = new Intl.DateTimeFormat('en-GB', { month: 'long' })
const arrow = 'grid size-[44px] shrink-0 place-items-center rounded-xl text-primary aria-disabled:[&>svg]:opacity-40 focus-visible:outline-2 focus-visible:outline-accent-text'

/** Monthly results independent of the selected reporting period. */
export interface DrivingTrendsProps {
  months: DrivingMonth[] | null
  layoutMode: AnalyticsLayoutMode
  error: unknown
  onReviewSession: (id: string) => void
}

/** Compares measured driving intervals over the last twelve local calendar months. */
export function DrivingTrends({ months, layoutMode, error, onReviewSession }: DrivingTrendsProps) {
  const heading = useId()
  const [picked, setPicked] = useState<number | null>(null)
  const latest = months?.at(-1)
  const index = months?.findIndex(m => m.date.getTime() === picked) ?? -1
  const selected = index < 0 ? (months?.length ?? 0) - 1 : index
  const current = months?.[selected]
  // Keep the arrows focusable at either end and ignore out-of-range activation.
  function select(i: number) {
    if (months?.[i]) setPicked(months[i].date.getTime())
  }

  const metrics = [
    {
      label: 'Driving cost incl. base fees', unit: '€ / 100 km', color: 'text-accent-text',
      points: months?.map(({ date, result }) => {
        const cents = result.status === 'ready' ? result.centsPer100Km : null
        return { date, value: cents === null ? null : cents / 100,
          text: cents !== null ? formatCentsToDecimal(cents) : result.status === 'ready' ? 'Base fee unavailable' : '—' }
      }) ?? [],
    },
    {
      label: 'Consumption', unit: 'kWh / 100 km', color: 'text-[#007c79] dark:text-[#54d6ca]',
      points: months?.map(({ date, result }) => ({
        date, value: result.status === 'ready' ? result.kwhPer100Km : null,
        text: result.status === 'ready' ? consumption.format(result.kwhPer100Km) : '—',
      })) ?? [],
    },
  ]
  function describe(metric: typeof metrics[number], i: number) {
    const result = months?.[i].result
    if (result?.status === 'unavailable') return reasons[result.reason]
    const point = metric.points[i]
    return point.value === null ? point.text : point.text + ' ' + metric.unit
  }

  return (
    <section aria-labelledby={heading} className="space-y-3">
      <p className="text-xs font-bold uppercase tracking-wider text-slab-secondary">
        Last 12 months{months && latest && ` · ${short.format(months[0].date)} – ${short.format(latest.date)}`}
      </p>
      <Slab padding="none" className="@container/trends wrap-anywhere px-[20px] py-4 text-sm text-slab-secondary md:px-8 md:py-6">
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <div className="flex items-center gap-1">
            <h2 id={heading} className="font-semibold text-primary">Driving trends</h2>
            <AnalyticsInfoDisclosure layoutMode={layoutMode} heading="About driving trends"
              explanation="Each month uses the same readings, battery correction and base fees as Driving. Log every charge, including home and free charging. Gaps mean a value is unavailable. Select a month in either chart to see why."
              closeLabel="Close driving trends information" dismissLabel="Dismiss driving trends information" triggerKey="driving-trends" />
          </div>
          {current && months && (
            <div className="flex w-full items-center justify-between rounded-xl @max-[9rem]/trends:flex-wrap bg-primary/5 @min-[36rem]/trends:w-[18rem]">
              <button type="button" className={arrow} aria-label="Previous trend month" aria-disabled={selected === 0} onClick={() => select(selected - 1)}><ChevronLeft size={18} /></button>
              <span className="text-center font-semibold text-primary @max-[9rem]/trends:order-first @max-[9rem]/trends:w-full">{full.format(current.date)}</span>
              <button type="button" className={arrow} aria-label="Next trend month" aria-disabled={selected === months.length - 1} onClick={() => select(selected + 1)}><ChevronRight size={18} /></button>
            </div>
          )}
        </div>
        {error != null ? <p>Driving trends unavailable.</p> : months && latest && current ? (
          <>
            <div className="divide-y divide-slab-border">
              {metrics.map(metric => (
                <DrivingTrendChart key={metric.label} {...metric} selected={selected} select={select}
                  valueText={full.format(current.date) + ', ' + describe(metric, selected)} />
              ))}
            </div>
            <div className="sr-only" aria-live="polite" aria-atomic="true">
              {full.format(current.date)}, {metrics.map(metric => metric.label + ', ' + describe(metric, selected)).join('. ')}
            </div>
            {current.result.status === 'unavailable' && !current.result.ambiguous.length && <p>{reasons[current.result.reason]}</p>}
            <ReadingWarnings result={current.result} onReviewSession={onReviewSession} />
            <div className="sr-only">
              <table>
                <caption>Driving trends by month</caption>
                <thead><tr><th>Month</th><th>Driving cost incl. base fees</th><th>Consumption</th></tr></thead>
                <tbody>{months.map(({ date }, i) => (
                  <tr key={date.getTime()}><th scope="row">{full.format(date)}</th>
                    {metrics.map(metric => <td key={metric.label}>{describe(metric, i)}</td>)}
                  </tr>
                ))}</tbody>
              </table>
            </div>
            <p className="text-right text-xs">{monthName.format(latest.date)} in progress</p>
          </>
        ) : <p aria-busy="true">Loading driving trends…</p>}
      </Slab>
    </section>
  )
}
