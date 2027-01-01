import type { KeyboardEvent } from 'react'

const ticks = new Intl.NumberFormat('de-DE', { notation: 'compact', maximumFractionDigits: 1 })
const month = new Intl.DateTimeFormat('en-US', { month: 'short' })

/** A single scale and its shared month-selection control. */
export interface DrivingTrendChartProps {
  label: string
  unit: string
  color: string
  points: { date: Date; value: number | null; text: string }[]
  selected: number
  select: (index: number) => void
  valueText: string
}

function scale(values: number[]) {
  if (!values.length) return []
  const min = Math.min(...values)
  const max = Math.max(...values)
  const padding = Math.max(1, (max - min) / 8)
  const low = Math.max(0, Math.floor(min - padding))
  const high = Math.ceil(max + padding)
  return [high, (high + low) / 2, low]
}

/** Draws only adjacent measured pairs, retaining a selectable slot for every gap. */
export function DrivingTrendChart({ label, unit, color, points, selected, select, valueText }: DrivingTrendChartProps) {
  const axis = scale(points.flatMap(p => p.value === null ? [] : [p.value]))
  const x = (i: number) => `${(i + 0.5) * 100 / points.length}%`
  const y = (value: number) => `${100 * (axis[0] - value) / (axis[0] - axis[2])}%`
  const current = points[selected]

  function navigate(event: KeyboardEvent) {
    const keys: Record<string, number> = {
      ArrowLeft: selected - 1, ArrowDown: selected - 1, ArrowRight: selected + 1, ArrowUp: selected + 1,
      Home: 0, End: points.length - 1,
    }
    if (!Object.hasOwn(keys, event.key)) return
    event.preventDefault()
    select(keys[event.key])
  }

  return (
    <div className="grid items-center gap-2 py-3 md:@min-[40rem]/trends:grid-cols-[14rem_minmax(0,1fr)]">
      <div>
        <h3 className="font-medium">{label}</h3>
        <p className="flex flex-wrap items-baseline gap-x-2 font-semibold text-primary tabular-nums">
          <span className={current.value === null ? '' : 'text-3xl font-bold tracking-tight'}>
            {current.value === null ? '—' : current.text}
          </span>{' '}
          <span>{unit}</span>
        </p>
        {current.value === null && current.text !== '—' && <p>{current.text}</p>}
      </div>
      <div className="grid grid-cols-[3rem_minmax(0,1fr)] gap-1 text-xs">
        <div aria-hidden="true" className="relative mt-3 h-[90px] text-right tabular-nums">
          {axis.map((tick, i) => <span key={i} style={{ top: `${i * 50}%` }} className="absolute right-0 -translate-y-1/2">{ticks.format(tick)}</span>)}
        </div>
        <div role="slider" tabIndex={0} aria-label={label} aria-valuemin={1} aria-valuemax={points.length}
          aria-valuenow={selected + 1} aria-valuetext={valueText}
          className="relative cursor-pointer rounded-lg pt-3 outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent-text"
          onKeyDown={navigate}
          onClick={event => {
            const { left, width } = event.currentTarget.getBoundingClientRect()
            select(Math.min(points.length - 1, Math.floor((event.clientX - left) * points.length / width)))
          }}>
          <div aria-hidden="true" className="absolute top-0 h-[calc(90px+1.5rem)] -translate-x-1/2 rounded-lg bg-accent/15"
            style={{ left: x(selected), width: `${100 / points.length}%` }} />
          <svg aria-hidden="true" width="100%" height="90" className={`overflow-visible ${color}`}>
            {[0, 50, 100].map(t => <line key={t} x2="100%" y1={t + '%'} y2={t + '%'} className="stroke-slab-border" />)}
            {points.map(({ value }, i) => {
              const previous = points[i - 1]?.value
              return value !== null && previous != null && (
                <line key={i} x1={x(i - 1)} y1={y(previous)} x2={x(i)} y2={y(value)} stroke="currentColor" strokeWidth="2" />
              )
            })}
            {points.map(({ value }, i) => value !== null && (
              <circle key={i} cx={x(i)} cy={y(value)} r={i === selected ? 5 : 3}
                stroke="currentColor" strokeWidth={i === selected ? 2 : 0} className={i === selected ? 'fill-surface' : 'fill-current'} />
            ))}
          </svg>
          <div aria-hidden="true" className="mt-4 grid grid-cols-12 text-center">
            {points.map(({ date }, i) => (
              <span key={i} className={i === selected ? 'font-bold text-primary underline underline-offset-2' : ''}>
                <span className="hidden @min-[30rem]/trends:inline">{month.format(date)}</span>
                <span className={`@min-[30rem]/trends:hidden ${i !== selected && (i % 3 !== 0 || Math.abs(i - selected) === 1) ? '@max-[15rem]/trends:invisible' : ''}`}>{month.format(date)[0]}</span>
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
