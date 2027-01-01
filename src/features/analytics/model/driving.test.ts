import { describe, expect, it } from 'vitest'
import type { ChargingPlan } from '../../charging-plans'
import type { ChargingSession } from '../../charging-sessions'
import { calculateDrivingTrends, createDrivingCalculator } from './driving'

const november = { startUtc: new Date(2026, 10, 1), endUtc: new Date(2026, 11, 1) }
const noPlans = { status: 'ready' as const, planVersions: [] }

function charge(day: number, km?: number, start?: number, energy = 190, cost = 7600): ChargingSession {
  const date = new Date(2026, 10, day, 12)
  return {
    id: crypto.randomUUID(), user_id: 'driver', session_timestamp: date,
    session_mode: 'ad_hoc', provider_id: null, tariff_plan_id: null, plan_selection_id: null,
    pricing_context: 'ad_hoc', ad_hoc_pricing: { pricePerKwh: 40 },
    provider_name_snapshot: 'Home', charging_type: 'AC', applied_session_fee: 0,
    odometer_km: km, start_soc_percentage: start, kwh_billed: energy, total_cost: cost,
    created_at: date, updated_at: date,
  }
}

const calibration = [15, 21, 22.5, 24, 45].map((energy, index) => ({
  ...charge(-index, undefined, 20, energy), end_soc_percentage: 50,
}))

/** Exercises the measured interval and pricing through the same calculator for any Analytics window. */
describe('Driving per 100 km', () => {
  it.each([
    [60, 40, 20.5, 820],
    [40, 60, 17.5, 700],
  ])('corrects 190 billed kWh from %i to %i at the included rate', (start, end, kwh, cents) => {
    // Arrange: Five older charges give a median 0.75 kWh per percentage point.
    const calculate = createDrivingCalculator([...calibration, charge(2, 0, start), charge(29, 1000, end, 99, 0)])

    // Act
    const result = calculate(november, noPlans)

    // Assert: The final charge is for later driving.
    expect(result).toMatchObject({ status: 'ready', distanceKm: 1000, kwhPer100Km: kwh, centsPer100Km: cents })
  })

  it.each([
    ['readings', [charge(2, 0), charge(8, undefined, 60), charge(29, 1000, 40)]],
    ['readings', [charge(2, 0, -1), charge(29, 1000, 40)]],
    ['distance', [charge(2, 0, 0), charge(3, 499, 0)]],
    ['charges', [charge(2, 0, 10), charge(5, undefined, undefined, NaN), charge(8, 500, 60)]],
    ['charges', [charge(2, 0, 10, 0), charge(8, 500, 60)]],
    ['charges', [charge(2, 0, 10, 190, -1), charge(8, 500, 60)]],
    ['charges', [charge(2, 0, 10, 190, 0.1), charge(8, 500, 60)]],
    ['charges', [charge(2, 0, 10, 190, NaN), charge(8, 500, 60)]],
    ['battery', [charge(2, 0, 0, 30), charge(8, 500, 100)]],
    ['battery', [charge(2, 0, 0, 75), charge(8, 500, 100)]],
  ] as const)('explains unavailable %s rather than inventing a value (%#)', (reason, charges) => {
    // Arrange
    const calculate = createDrivingCalculator([...calibration, ...charges])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'unavailable', reason })
  })

  it('requires five valid gains of at least 30 points even with equal starting levels', () => {
    // Arrange
    const invalid = [
      { ...charge(-8, undefined, 10), end_soc_percentage: 39 },
      { ...charge(-9, undefined, 71), end_soc_percentage: 101 },
      { ...charge(-10), end_soc_percentage: 80 },
      { ...calibration[0], kwh_billed: 0 },
      { ...calibration[1], deleted_at: new Date() },
    ]
    // Act
    const calculate = createDrivingCalculator([...calibration.slice(1), ...invalid, charge(2, 0, 0), charge(3, 500, 0)])
    // Assert
    expect(calculate(november, noPlans)).toMatchObject({ status: 'unavailable', reason: 'calibration' })
  })

  it('uses the even median, weighted price and every intervening charge at exactly 500 km', () => {
    // Arrange: Median 0.775, 80 billed plus 15.5 corrected at 25 cents per kWh.
    const extra = { ...charge(-6, undefined, 10, 40), end_soc_percentage: 50 }
    const calculate = createDrivingCalculator([...calibration, extra, charge(2, 0, 60, 30, 2000),
      charge(5, undefined, undefined, 50, 0), charge(6, 500, 40, NaN, NaN)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', kwhPer100Km: 19.1, centsPer100Km: 477.5 })
  })

  it('orders a single day by odometer regardless of entry order or historical timestamps', () => {
    // Arrange: An earlier charge without start SoC is before the first reading.
    const before = charge(4, 1)
    const first = charge(4, 100, 50, 40, 0)
    const middle = charge(4, 500, undefined, 60, 0)
    const last = charge(4, 600, 50)
    last.session_timestamp.setHours(10)
    // Act
    for (const order of [[last, middle, first, before], [before, first, last, middle], [middle, before, last, first]]) {
      const result = createDrivingCalculator([...calibration, ...order])(november, noPlans)
      // Assert
      expect(result).toMatchObject({ status: 'ready', distanceKm: 500, kwhPer100Km: 20, centsPer100Km: 0 })
    }
  })

  it.each([2, 9])('keeps a unique endpoint when two interior charges tie on day %i', day => {
    // Arrange: Both tied charges fall inside the interval in either order.
    const first = charge(2, 1000, 40, 40, 1600)
    const last = charge(9, 1600, 40)
    const tied = [charge(day, 1200, 40, 20, 800), charge(day, 1200, 50, 30, 1200)]

    // Act
    for (const order of [tied, [...tied].reverse()]) {
      const result = createDrivingCalculator([...calibration, first, ...order, last])(november, noPlans)

      // Assert: 90 kWh and 36 euros over 600 km.
      expect(result).toMatchObject({ status: 'ready', distanceKm: 600, kwhPer100Km: 15, centsPer100Km: 600 })
    }
  })

  it.each([undefined, 100])('moves inside ambiguous days with missing or tied odometers (%s)', km => {
    // Arrange
    const charges = [
      charge(1, 100, 50), charge(1, km), charge(3, 300, 30, 50, 0),
      charge(4, 400, 50, 10, 0), charge(4, undefined, undefined, 40, 0),
      charge(7, 800, 30), charge(9, 900, 50), charge(9, km == null ? undefined : 900),
    ]
    // Act
    const result = createDrivingCalculator([...calibration, ...charges.reverse()])(november, noPlans)
    // Assert: Include every charge on the ambiguous middle day.
    expect(result).toMatchObject({ status: 'ready', distanceKm: 500, kwhPer100Km: 20,
      firstDate: new Date(2026, 10, 3, 12), lastDate: new Date(2026, 10, 7, 12) })
  })

  it.each([
    ['first', [charge(2, 100, 50, 10, 0), charge(2, 100, 60, 10, 0), charge(2, 200, 40, 140, 0), charge(20, 900, 40)]],
    ['last', [charge(2, 200, 40, 140, 0), charge(20, 900, 40), charge(20, 950, 50, 10, 0), charge(20, 950, 60, 10, 0)]],
  ])('uses the reading beside a tie as the %s endpoint', (_, charges) => {
    // Arrange: Either order of the tied charges leaves them outside the interval.
    // Act
    for (const order of [charges, [...charges].reverse()]) {
      const result = createDrivingCalculator([...calibration, ...order])(november, noPlans)
      // Assert: 140 kWh over 700 km.
      expect(result).toMatchObject({ status: 'ready', distanceKm: 700, kwhPer100Km: 20 })
    }
  })

  it.each([99999, 1])('omits a unique typo at %i km but keeps its energy and spend', km => {
    // Arrange: An odometer without SoC outside the selection also provides evidence.
    const typo = charge(10, km, 10, 50, 1000)
    const calculate = createDrivingCalculator([...calibration, charge(0, 1000), charge(2, 1100, 50, 150, 5000),
      typo, charge(20, 2100, 50), charge(31, 2200)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', distanceKm: 1000, kwhPer100Km: 20,
      centsPer100Km: 600, suspects: [typo] })
  })

  it('uses other months to resolve a contradiction and excludes the whole affected boundary day', () => {
    // Arrange
    const typo = charge(2, 200)
    const calculate = createDrivingCalculator([...calibration, charge(-1, 900), charge(0, 1000),
      charge(2, 1100, 10), typo, charge(3, 1200, 20), charge(9, 1800, 20)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', distanceKm: 600, suspects: [typo] })
  })

  it.each([
    [charge(2, 2000, 10), charge(3, 1000, 20)],
    [charge(2, 1000, 10), charge(2, 2501, 20)],
    [charge(2, 0, 10), charge(2, 1000, 20), charge(2, 2000, 30)],
    [charge(2, 0, 10), charge(2, 1000, 20), charge(3, 2501, 30), charge(3, 2600, 40)],
    [charge(2, 0, 10), charge(3, 100, 20), charge(5, 4100, 30), charge(6, 4200, 40)],
  ])('withholds ambiguous repairs within a day or between days (%#)', (...rows) => {
    // Arrange
    const calculate = createDrivingCalculator([...calibration, ...rows])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'unavailable', reason: 'ambiguous' })
  })

  it.each([
    ['two full driving days', [[10, 10000], [10, 10300], [10, 10600], [10, 10850], [11, 11100], [11, 11400], [11, 11650]]],
    ['one fewer stop on the second day', [[10, 10000], [10, 10050], [10, 10600], [11, 10900], [11, 11600]]],
    ['a single stop on the second day', [[10, 10000], [10, 11000], [11, 12000]]],
    ['most of the distance on the second day', [[10, 10000], [11, 10500], [11, 11900]]],
    ['three driving days', [[10, 10000], [10, 10900], [11, 11200], [11, 11800], [12, 12100], [12, 12400]]],
    ['the full limit within and between days', [[10, 9500], [10, 11000], [11, 12500]]],
  ] as const)('accepts a long trip with %s', (_, stops) => {
    // Arrange: Each value is plausible beside its neighbours. Only the whole trip exceeds one day's limit.
    const calculate = createDrivingCalculator([...calibration, charge(2, 9000, 40),
      ...stops.map(([day, km]) => charge(day, km, 40)), charge(20, 13000, 40)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', distanceKm: 4000, suspects: [], ambiguous: [] })
  })

  it.each([
    ['high', 71400],
    ['low', 1400],
    ['just beyond the limit from the previous day', 12351],
  ])('still finds a %s odometer during a long trip', (_, km) => {
    // Arrange
    const typo = charge(11, km, 40)
    const calculate = createDrivingCalculator([...calibration, charge(2, 9000, 40),
      charge(10, 10000, 40), charge(10, 10300, 40), charge(10, 10850, 40), typo,
      charge(12, 12400, 40), charge(12, 12600, 40), charge(20, 13000, 40)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', distanceKm: 4000, suspects: [typo], ambiguous: [] })
  })

  it('names the conflicting value outside the window, but no unrelated conflict', () => {
    // Arrange: The conflict in August is separate from the one across the month end.
    const before = charge(-1, 2000, 40)
    const inside = charge(2, 1000, 40)
    const calculate = createDrivingCalculator([...calibration, charge(-80, 200), charge(-79, 100), before, inside])
    const october = { startUtc: new Date(2026, 9, 1), endUtc: new Date(2026, 10, 1) }
    // Act
    for (const window of [november, october]) {
      const result = calculate(window, noPlans)
      // Assert
      expect(result).toMatchObject({ status: 'unavailable', reason: 'ambiguous', suspects: [], ambiguous: [before, inside] })
    }
  })

  it('names an implausible jump across the boundary without a separate later conflict', () => {
    // Arrange: Both December values are plausible after November but contradict each other.
    const before = charge(-1, 1000, 40)
    const inside = charge(2, 9000, 40)
    const calculate = createDrivingCalculator([...calibration, before, inside, charge(40, 10000), charge(41, 9500)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'unavailable', reason: 'ambiguous', ambiguous: [before, inside] })
  })

  it('keeps a window measurable if the conflict lies entirely outside it', () => {
    // Arrange
    const calculate = createDrivingCalculator([...calibration, charge(-20, 200), charge(-19, 100),
      charge(2, 1000, 40), charge(9, 2000, 40)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', ambiguous: [] })
  })

  it('keeps the unique minimum repair in this window despite an unrelated tie elsewhere', () => {
    // Arrange: Both distant readings are plausible on their own. Neither can resolve the earlier tie.
    const errors = [charge(5, 13000), charge(8, 12000)]
    const calculate = createDrivingCalculator([...calibration, charge(-25, 100), charge(-24, 0),
      charge(2, 1000, 40), charge(3, 1100), ...errors, charge(9, 2000), charge(10, 2500, 40)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', distanceKm: 1500, suspects: errors })
  })

  function plan(id: string, providerId = id, fee = 1000): ChargingPlan {
    const date = new Date('2026-01-01')
    return {
      id, user_id: 'driver', provider_id: providerId, name: id, valid_from: date, valid_to: null,
      created_at: date, updated_at: date, session_fee: 0, monthly_base_fee: fee,
    }
  }

  function qualify(day: number, tariff: ChargingPlan): ChargingSession {
    const old = charge(day)
    return {
      ...old, session_mode: 'plan', provider_id: tariff.provider_id, tariff_plan_id: tariff.id,
      pricing_context: 'standard', ad_hoc_pricing: undefined,
    }
  }

  it('anchors twelve months to today, including fees and excluding later readings this month', () => {
    // Arrange: November has seven fee days. December has no receipts. January 20 is still ahead.
    const tariff = plan('a')
    const calculate = createDrivingCalculator([...calibration, qualify(1, tariff),
      charge(5, 0, 60), charge(11, 1000, 40), charge(63, 2000, 60), charge(81, 3000, 40)])
    // Act
    const months = calculateDrivingTrends(calculate, { status: 'ready', planVersions: [tariff] }, new Date(2027, 0, 15))
    // Assert
    expect(months).toHaveLength(12)
    expect(months[0].date).toEqual(new Date(2026, 1, 1))
    expect(months[9].result).toMatchObject({ status: 'ready', centsPer100Km: 843.3, kwhPer100Km: 20.5 })
    expect(months[10].result).toMatchObject({ status: 'unavailable', reason: 'readings' })
    expect(months[11]).toMatchObject({ date: new Date(2027, 0, 1), result: { status: 'unavailable', reason: 'readings' } })
  })

  it('counts both measured dates and rounds qualifying fees once per provider, outside the energy rate', () => {
    // Arrange: Seven days of November. Each provider adds 233 cents, even without a charge in the interval.
    const a = plan('a')
    const b = plan('b')
    const calculate = createDrivingCalculator([...calibration, qualify(1, a), qualify(29, b),
      charge(5, 0, 60), charge(11, 1000, 40), qualify(31, plan('unrelated'))])
    // Act
    const result = calculate(november, { status: 'ready', planVersions: [a, b] })
    // Assert
    expect(result).toMatchObject({ status: 'ready', centsPer100Km: 866.6, kwhPer100Km: 20.5 })
  })

  it('charges one day even if both readings are on the same day', () => {
    // Arrange
    const tariff = plan('a')
    const calculate = createDrivingCalculator([...calibration, qualify(1, tariff),
      charge(5, 0, 50, 100, 0), charge(5, 500, 50)])
    // Act
    const result = calculate(november, { status: 'ready', planVersions: [tariff] })
    // Assert
    expect(result).toMatchObject({ status: 'ready', centsPer100Km: 6.6, kwhPer100Km: 20 })
  })

  it('qualifies the last charge and prorates across months, respecting exclusive tariff ends', () => {
    // Arrange: Oct 31 costs 100 cents, Nov 1 and 2 cost 200 cents each. Nov 3 is after retirement.
    const october = { ...plan('old', 'a', 3100), valid_to: new Date('2026-11-01'), deleted_at: new Date('2026-12-01') }
    const novemberPlan = { ...plan('new', 'a', 6000), valid_from: new Date('2026-11-01'), valid_to: new Date('2026-11-03') }
    const last = { ...qualify(2, novemberPlan), odometer_km: 1000, start_soc_percentage: 50 }
    const calculate = createDrivingCalculator([...calibration.slice(1), { ...calibration[0], session_timestamp: new Date(2026, 8, 1) },
      qualify(-10, october), charge(0, 0, 50, 200, 0), last])
    // Act
    const result = calculate({ ...november, startUtc: new Date(2026, 9, 20) },
      { status: 'ready', planVersions: [october, novemberPlan] })
    // Assert
    expect(result).toMatchObject({ status: 'ready', centsPer100Km: 50, kwhPer100Km: 20 })
  })

  it('preserves consumption with missing, overlapping or unreadable qualifying history', () => {
    // Arrange
    const tariffs = [plan('a'), plan('b', 'a')]
    const calculate = createDrivingCalculator([...calibration, ...tariffs.map(t => qualify(1, t)),
      charge(2, 0, 60), charge(9, 1000, 40)])
    // Act
    for (const history of [{ status: 'unreadable' }, noPlans, { status: 'ready', planVersions: tariffs }] as const) {
      // Assert
      expect(calculate(november, history)).toMatchObject({ status: 'ready', centsPer100Km: null, kwhPer100Km: 20.5 })
    }
  })

  it('counts valid legacy timestamps and keeps malformed dates out of odometer checks', () => {
    // Arrange: Dexie can contain ISO strings and numeric timestamps from older writes.
    const dated = (row: ChargingSession, value: string | number) => ({
      ...row, session_timestamp: value as unknown as Date,
    })
    const first = charge(2, 1000, 50, 100, 4000)
    const middle = charge(10, undefined, undefined, 50, 1000)
    const last = charge(20, 2000, 50)
    // Act
    const calculate = createDrivingCalculator([...calibration,
      dated(first, first.session_timestamp.toISOString()), dated(middle, middle.session_timestamp.toISOString()),
      dated(last, last.session_timestamp.getTime()), dated(charge(4, 99999, 50), 'not-a-date')])
    // Assert
    expect(calculate(november, noPlans)).toMatchObject({
      status: 'ready', kwhPer100Km: 15, centsPer100Km: 500, suspects: [], firstDate: first.session_timestamp,
    })
  })

  it('retains the snapshotted cent sum at a half-cent boundary with no battery change', () => {
    // Arrange: 56.20 euros over 800 km is exactly 7.025 euros per 100 km.
    const calculate = createDrivingCalculator([...calibration, charge(2, 1000, 50, 35, 1365),
      charge(4, undefined, undefined, 44.1, 1720), charge(7, undefined, undefined, 65, 2535),
      charge(9, 1800, 50)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', centsPer100Km: 702.5 })
  })

  it('keeps decimal energy on the same display boundary in any order', () => {
    // Arrange: 120.30 kWh over 600 km is exactly 20.05 kWh per 100 km.
    const charges = [33.6, 33.21, 22.49].map(kwh => charge(5, undefined, undefined, kwh))
    for (const order of [charges, [...charges].reverse()]) {
      // Act
      const result = createDrivingCalculator([...calibration, charge(2, 0, 40, 31), ...order,
        charge(9, 600, 40)])(november, noPlans)
      // Assert
      expect(result).toMatchObject({ status: 'ready', kwhPer100Km: 20.05 })
    }
  })

  it('uses the same local calendar for timed receipts across midnight and for the distance limit', () => {
    // Arrange: Both stamps share a UTC day but the second is on the next local date.
    const zone = process.env.TZ
    process.env.TZ = 'Europe/Berlin'
    try {
      const first = { ...charge(2, 1400, 60), session_timestamp: new Date('2026-11-02T15:00:00Z') }
      const second = { ...charge(3, 1000, 60), session_timestamp: new Date('2026-11-02T23:45:00Z') }
      const bounds = { startUtc: new Date(2026, 10, 1), endUtc: new Date(2026, 11, 1) }
      // Act
      const result = createDrivingCalculator([...calibration, first, second, charge(20, 2000, 40)])(bounds, noPlans)
      // Assert: Either of the first two readings could be wrong.
      expect(result).toMatchObject({ status: 'unavailable', reason: 'ambiguous', ambiguous: [first, second] })
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  it('keeps a half-cent tie after subtracting energy left in the battery', () => {
    // Arrange: 85% of 4,869 cents spread over 510 km is exactly 811.5 cents per 100 km.
    const calculate = createDrivingCalculator([...calibration, charge(2, 0, 30, 50, 2400),
      charge(5, undefined, undefined, 50, 2469), charge(8, 510, 50)])
    // Act
    const result = calculate(november, noPlans)
    // Assert
    expect(result).toMatchObject({ status: 'ready', centsPer100Km: 811.5 })
  })
})
