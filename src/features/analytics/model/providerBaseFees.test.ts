import { describe, expect, it } from 'vitest'
import type { ChargingPlan } from '../../charging-plans'
import type { ChargingSession } from '../../charging-sessions'
import { createAnalyticsPeriod, type AnalyticsPeriodSelection } from './analyticsPeriods'
import {
  calculateBillingProviderBreakdown,
  getProviderPriceInclBaseFeeCtPerKwh,
} from './billingProviderBreakdown'
import { addProviderBaseFees, type TariffHistory } from './providerBaseFees'

const utcDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`)
const december: AnalyticsPeriodSelection = { kind: 'month', month: { year: 2026, month: 11 } }
const sevenDays: AnalyticsPeriodSelection = { kind: 'preset', preset: '7-days' }
const afterDecember = new Date(2027, 0, 15, 12)

function buildPlan(overrides: Pick<ChargingPlan, 'id'> & Partial<ChargingPlan>): ChargingPlan {
  return {
    user_id: 'user-1',
    provider_id: 'ionity',
    name: 'Power',
    valid_from: utcDate('2026-01-01'),
    valid_to: null,
    monthly_base_fee: 1000,
    session_fee: 0,
    created_at: utcDate('2026-01-01'),
    updated_at: utcDate('2026-01-01'),
    ...overrides,
  }
}

interface SessionInput {
  /** Local calendar day as [month, day] in 2026, month counted from 1. */
  on: readonly [month: number, day: number]
  planId?: string
  providerId?: string
  name?: string
  kwh?: number
  cost?: number
  deleted?: boolean
}

let nextSessionId = 0

function buildSession({
  on: [month, day], planId, providerId = 'ionity', name = 'Ionity', kwh = 10, cost = 390, deleted = false,
}: SessionInput): ChargingSession {
  const timestamp = new Date(2026, month - 1, day, 12)
  nextSessionId += 1
  const shared = {
    id: `session-${String(nextSessionId).padStart(4, '0')}`,
    user_id: 'user-1',
    session_timestamp: timestamp,
    provider_name_snapshot: name,
    charging_type: 'DC' as const,
    kwh_billed: kwh,
    total_cost: cost,
    applied_session_fee: 0,
    created_at: timestamp,
    updated_at: timestamp,
    ...(deleted ? { deleted_at: timestamp } : {}),
  }

  return planId
    ? { ...shared, session_mode: 'plan', provider_id: providerId, tariff_plan_id: planId, pricing_context: 'standard' }
    : {
        ...shared,
        session_mode: 'ad_hoc',
        provider_id: null,
        tariff_plan_id: null,
        plan_selection_id: null,
        pricing_context: 'ad_hoc',
        ad_hoc_pricing: { pricePerKwh: 39 },
      }
}

function groupsFor(
  sessions: readonly ChargingSession[],
  plans: readonly ChargingPlan[] | 'unreadable',
  selection: AnalyticsPeriodSelection = december,
  now: Date = afterDecember,
) {
  const period = createAnalyticsPeriod(selection, now)
  const tariffHistory: TariffHistory = plans === 'unreadable'
    ? { status: 'unreadable' }
    : { status: 'ready', planVersions: plans }
  return addProviderBaseFees(
    calculateBillingProviderBreakdown(sessions, period),
    { sessions, tariffHistory, period },
  ).groups
}

/**
 * Test suite for base fees on the rows of the selected period.
 *
 * Covers which days and months count, which row receives a provider's fees,
 * and which problems make only that row's price unavailable.
 */
describe('addProviderBaseFees', () => {
  it.each([
    [40, 1560, 64],
    [100, 3900, 49],
    [250, 9750, 43],
  ])('adds a whole monthly fee to the price of %d kWh', (kwh, cost, expectedCtPerKwh) => {
    // Arrange
    const sessions = [buildSession({ on: [12, 5], planId: 'power', kwh, cost })]

    // Act
    const [ionity] = groupsFor(sessions, [buildPlan({ id: 'power' })])

    // Assert
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 1000 })
    expect(getProviderPriceInclBaseFeeCtPerKwh(ionity)).toBe(expectedCtPerKwh)
  })

  it('counts the calendar month in full while it is in progress', () => {
    // Arrange: It is 10 December.
    const sessions = [buildSession({ on: [12, 5], planId: 'power', kwh: 40, cost: 1560 })]

    // Act
    const [ionity] = groupsFor(sessions, [buildPlan({ id: 'power' })], december, new Date(2026, 11, 10, 18))

    // Assert
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 1000 })
    expect(getProviderPriceInclBaseFeeCtPerKwh(ionity)).toBe(64)
  })

  it('counts seven days of a tariff last used earlier in the month', () => {
    // Arrange: 19 to 25 December; the paid tariff was last used on 5 December.
    const plans = [
      buildPlan({ id: 'power' }),
      buildPlan({ id: 'direct', name: 'Direct', monthly_base_fee: 0 }),
    ]
    const sessions = [
      buildSession({ on: [12, 5], planId: 'power' }),
      buildSession({ on: [12, 21], planId: 'direct', kwh: 20, cost: 1180 }),
    ]

    // Act
    const [ionity] = groupsFor(sessions, plans, sevenDays, new Date(2026, 11, 25, 18))

    // Assert: 2,26 EUR and 0,70 EUR/kWh.
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 226 })
    expect(getProviderPriceInclBaseFeeCtPerKwh(ionity)).toBeCloseTo(70.3, 5)
  })

  it('counts each day of a month at the fee that applied on it', () => {
    // Arrange: 15 days at 10,00 EUR, then 16 days at 20,00 EUR.
    const plans = [
      buildPlan({ id: 'before', valid_to: utcDate('2026-12-16') }),
      buildPlan({ id: 'after', valid_from: utcDate('2026-12-16'), monthly_base_fee: 2000 }),
    ]

    // Act
    const [ionity] = groupsFor([buildSession({ on: [12, 5], planId: 'before' })], plans)

    // Assert
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 1516 })
  })

  it('adds the days of two months before rounding once', () => {
    // Arrange: 27 November to 3 December is 4/30 and 3/31 of the fee.
    const sessions = [
      buildSession({ on: [11, 28], planId: 'power' }),
      buildSession({ on: [12, 2], planId: 'power' }),
    ]

    // Act
    const [ionity] = groupsFor(
      sessions, [buildPlan({ id: 'power', monthly_base_fee: 190 })], sevenDays, new Date(2026, 11, 3, 18),
    )

    // Assert: 25,33 ct + 18,39 ct. Rounding each month would give 43.
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 44 })
  })

  it('counts only the months of a range that have a session on the tariff', () => {
    // Arrange: 27 November to 3 December, with a session in December only.
    const sessions = [buildSession({ on: [12, 2], planId: 'power' })]

    // Act
    const [ionity] = groupsFor(sessions, [buildPlan({ id: 'power' })], sevenDays, new Date(2026, 11, 3, 18))

    // Assert: 3/31 of the fee.
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 97 })
  })

  it('ignores deleted sessions when it looks for months that count', () => {
    // Arrange: The only session on the paid tariff was deleted.
    const sessions = [
      buildSession({ on: [12, 5], planId: 'power', deleted: true }),
      buildSession({ on: [12, 21], planId: 'direct' }),
    ]
    const plans = [buildPlan({ id: 'power' }), buildPlan({ id: 'direct', name: 'Direct', monthly_base_fee: 0 })]

    // Act
    const [ionity] = groupsFor(sessions, plans)

    // Assert
    expect(ionity.baseFee).toBeUndefined()
  })

  it('counts a deleted tariff version that applied, but not one removed before its start', () => {
    // Arrange
    const plans = [
      buildPlan({ id: 'applied', valid_to: utcDate('2026-12-16'), deleted_at: utcDate('2026-12-20') }),
      buildPlan({ id: 'cancelled', valid_from: utcDate('2026-12-16'), deleted_at: utcDate('2026-12-10') }),
    ]

    // Act
    const [ionity] = groupsFor([buildSession({ on: [12, 5], planId: 'applied' })], plans)

    // Assert: 15/31 of the fee.
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 484 })
  })

  it('gives no fee to a row with only ad-hoc sessions', () => {
    // Arrange: The same company, once with a tariff and once ad hoc under another name.
    const sessions = [
      buildSession({ on: [12, 5], planId: 'power' }),
      buildSession({ on: [12, 6], name: 'Ionity ad hoc' }),
    ]

    // Act
    const groups = groupsFor(sessions, [buildPlan({ id: 'power' })])

    // Assert
    expect(groups.map(({ name, baseFee }) => [name, baseFee])).toEqual([
      ['Ionity', { status: 'ready', feeCents: 1000 }],
      ['Ionity ad hoc', undefined],
    ])
  })

  it('adds fees once, to the newest recorded name in the period', () => {
    // Arrange: The provider was renamed twice; the last name is outside 19 to 25 December.
    const sessions = [
      buildSession({ on: [12, 24], planId: 'power', name: 'New Name' }),
      buildSession({ on: [12, 20], planId: 'power', name: 'Old Name' }),
      buildSession({ on: [12, 28], planId: 'power', name: 'Later Name' }),
    ]

    // Act
    const groups = groupsFor(sessions, [buildPlan({ id: 'power' })], sevenDays, new Date(2026, 11, 25, 18))

    // Assert
    expect(groups.map(({ name, baseFee }) => [name, baseFee])).toEqual([
      ['New Name', { status: 'ready', feeCents: 226 }],
      ['Old Name', undefined],
    ])
  })

  it('adds the fees of two saved providers that share one recorded name', () => {
    // Arrange: The provider was deleted and saved again under a new ID.
    const plans = [
      buildPlan({ id: 'first' }),
      buildPlan({ id: 'second', provider_id: 'ionity-2', monthly_base_fee: 500 }),
    ]
    const sessions = [
      buildSession({ on: [12, 5], planId: 'first' }),
      buildSession({ on: [12, 6], planId: 'second', providerId: 'ionity-2' }),
    ]

    // Act
    const [ionity] = groupsFor(sessions, plans)

    // Assert
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 1500 })
  })

  it('reports overlapping paid tariffs for their own provider only', () => {
    // Arrange
    const plans = [
      buildPlan({ id: 'power' }),
      buildPlan({ id: 'premium', name: 'Premium' }),
      buildPlan({ id: 'enbw', provider_id: 'enbw', name: 'Flex' }),
    ]
    const sessions = [
      buildSession({ on: [12, 5], planId: 'power' }),
      buildSession({ on: [12, 6], planId: 'premium' }),
      buildSession({ on: [12, 7], planId: 'enbw', providerId: 'enbw', name: 'EnBW' }),
    ]

    // Act
    const groups = groupsFor(sessions, plans)
    const ionity = groups.find(({ name }) => name === 'Ionity')!
    const enbw = groups.find(({ name }) => name === 'EnBW')!

    // Assert
    expect(ionity.baseFee).toEqual({
      status: 'unavailable',
      problems: [{
        reason: 'overlapping_paid_tariffs',
        conflicts: [{ providerId: 'ionity', tariffNames: ['Power', 'Premium'], month: '2026-12' }],
      }],
    })
    expect(getProviderPriceInclBaseFeeCtPerKwh(ionity)).toBeNull()
    expect(getProviderPriceInclBaseFeeCtPerKwh(enbw)).toBe(139)
  })

  it('ignores an overlap outside the counted days', () => {
    // Arrange: Both tariffs applied from 1 to 9 December; 19 to 25 December counts.
    const plans = [
      buildPlan({ id: 'power', valid_to: utcDate('2026-12-10') }),
      buildPlan({ id: 'premium', name: 'Premium' }),
    ]
    const sessions = [
      buildSession({ on: [12, 5], planId: 'power' }),
      buildSession({ on: [12, 21], planId: 'premium' }),
    ]

    // Act
    const [ionity] = groupsFor(sessions, plans, sevenDays, new Date(2026, 11, 25, 18))

    // Assert
    expect(ionity.baseFee).toEqual({ status: 'ready', feeCents: 226 })
  })

  it.each([
    ['in a month the period touches', [12, 5] as const, { status: 'unavailable', problems: [{ reason: 'missing_tariff_history' }] }],
    ['in an earlier month', [11, 30] as const, { status: 'ready', feeCents: 226 }],
  ])('handles a missing tariff version used %s', (_, on, expected) => {
    // Arrange: 19 to 25 December touches December only.
    const sessions = [
      buildSession({ on, planId: 'missing' }),
      buildSession({ on: [12, 21], planId: 'power' }),
    ]

    // Act
    const [ionity] = groupsFor(sessions, [buildPlan({ id: 'power' })], sevenDays, new Date(2026, 11, 25, 18))

    // Assert
    expect(ionity.baseFee).toEqual(expected)
  })

  it('reports unreadable tariff history for every provider with a tariff session', () => {
    // Arrange
    const sessions = [
      buildSession({ on: [12, 5], planId: 'power', cost: 390 }),
      buildSession({ on: [12, 6], name: 'Ad hoc only', cost: 590 }),
    ]

    // Act
    const [adHoc, ionity] = groupsFor(sessions, 'unreadable')

    // Assert: The ad-hoc row keeps its price.
    expect(ionity.baseFee).toEqual({ status: 'unavailable', problems: [{ reason: 'unreadable_tariff_history' }] })
    expect(adHoc.baseFee).toBeUndefined()
    expect(getProviderPriceInclBaseFeeCtPerKwh(adHoc)).toBe(59)
  })

  it('keeps the price unavailable when the observed session rate is unavailable', () => {
    // Arrange: One session has no billed energy.
    const sessions = [
      buildSession({ on: [12, 5], planId: 'power' }),
      buildSession({ on: [12, 6], planId: 'power', kwh: 0 }),
    ]

    // Act
    const [ionity] = groupsFor(sessions, [buildPlan({ id: 'power' })])

    // Assert
    expect(getProviderPriceInclBaseFeeCtPerKwh(ionity)).toBeNull()
  })
})
