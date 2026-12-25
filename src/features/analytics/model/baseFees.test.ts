import { describe, expect, it } from 'vitest'
import type { ChargingPlan } from '../../charging-plans'
import type { ChargingSession } from '../../charging-sessions'
import { calculateProviderBaseFees } from './baseFees'

const utcDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`)

function buildPlan(
  overrides: Pick<ChargingPlan, 'id' | 'provider_id'> & Partial<ChargingPlan>,
): ChargingPlan {
  return {
    user_id: 'user-1',
    name: 'Monthly Plan',
    valid_from: utcDate('2026-01-01'),
    valid_to: null,
    monthly_base_fee: 1000,
    session_fee: 0,
    created_at: utcDate('2026-01-01'),
    updated_at: utcDate('2026-01-01'),
    ...overrides,
  }
}

function buildPlanSession(providerId: string, planId: string): ChargingSession {
  return {
    id: `session-${planId}`,
    user_id: 'user-1',
    session_timestamp: new Date(2026, 0, 5, 12),
    provider_name_snapshot: 'Provider',
    charging_type: 'AC',
    kwh_billed: 10,
    total_cost: 500,
    applied_session_fee: 0,
    created_at: utcDate('2026-01-05'),
    updated_at: utcDate('2026-01-05'),
    session_mode: 'plan',
    provider_id: providerId,
    tariff_plan_id: planId,
    pricing_context: 'standard',
  }
}

/**
 * Test suite for the per-provider base fee contract.
 *
 * Month qualification, proration and rounding are covered by the Overall Price
 * suite. These tests cover what that lifetime total cannot show.
 */
describe('calculateProviderBaseFees', () => {
  it('returns exact unrounded fees for each provider before the exclusive end day', () => {
    // Arrange: One provider has a fee; the other is used without one.
    const paid = buildPlan({ id: 'paid', provider_id: 'provider-paid' })
    const free = buildPlan({ id: 'free', provider_id: 'provider-free', monthly_base_fee: 0 })

    // Act: Count 1 to 10 January.
    const result = calculateProviderBaseFees({
      activeSessions: [
        buildPlanSession('provider-paid', 'paid'),
        buildPlanSession('provider-free', 'free'),
      ],
      chargingPlanVersions: [paid, free],
      countedUntil: utcDate('2026-01-11'),
    })

    // Assert: 1000 cents * 10/31 stays a fraction.
    expect(result).toEqual(new Map([
      ['provider-paid', { status: 'ready', feeCents: { numerator: 10000n, denominator: 31n } }],
      ['provider-free', { status: 'ready', feeCents: { numerator: 0n, denominator: 1n } }],
    ]))
  })

  it('limits missing history and overlaps to the affected provider', () => {
    // Arrange: One provider per outcome.
    const plans = [
      buildPlan({ id: 'ready', provider_id: 'provider-ready' }),
      buildPlan({ id: 'power', provider_id: 'provider-overlap', name: 'Power' }),
      buildPlan({ id: 'premium', provider_id: 'provider-overlap', name: 'Premium' }),
    ]

    // Act
    const result = calculateProviderBaseFees({
      activeSessions: [
        buildPlanSession('provider-ready', 'ready'),
        buildPlanSession('provider-overlap', 'power'),
        buildPlanSession('provider-overlap', 'premium'),
        buildPlanSession('provider-missing', 'unknown-plan'),
      ],
      chargingPlanVersions: plans,
      countedUntil: utcDate('2026-02-01'),
    })

    // Assert
    expect(result.get('provider-ready')).toEqual({
      status: 'ready',
      feeCents: { numerator: 1000n, denominator: 1n },
    })
    expect(result.get('provider-overlap')).toEqual({
      status: 'overlapping_paid_tariffs',
      conflicts: [{
        providerId: 'provider-overlap',
        tariffNames: ['Power', 'Premium'],
        month: '2026-01',
      }],
    })
    expect(result.get('provider-missing')).toEqual({ status: 'missing_tariff_history' })
  })

  it('reports missing history before an overlap of the same provider', () => {
    // Arrange: The provider has both problems.
    const plans = [
      buildPlan({ id: 'power', provider_id: 'provider-1', name: 'Power' }),
      buildPlan({ id: 'premium', provider_id: 'provider-1', name: 'Premium' }),
    ]

    // Act
    const result = calculateProviderBaseFees({
      activeSessions: [
        buildPlanSession('provider-1', 'power'),
        buildPlanSession('provider-1', 'premium'),
        buildPlanSession('provider-1', 'unknown-plan'),
      ],
      chargingPlanVersions: plans,
      countedUntil: utcDate('2026-02-01'),
    })

    // Assert
    expect(result).toEqual(new Map([
      ['provider-1', { status: 'missing_tariff_history' }],
    ]))
  })
})
