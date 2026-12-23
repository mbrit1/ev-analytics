import { beforeEach, describe, expect, it } from 'vitest'
import { db, type ChargingPlan } from '../../../infra/db'
import { getChargingPlanHistory, getChargingPlanVersions } from './planService'
import 'fake-indexeddb/auto'

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`)

const buildPlan = (overrides: Partial<ChargingPlan> = {}): ChargingPlan => ({
  id: crypto.randomUUID(),
  user_id: 'user-1',
  provider_id: 'provider-1',
  name: 'Lidl',
  valid_from: utc('2026-01-01'),
  valid_to: null,
  ac_price_per_kwh: 49,
  dc_price_per_kwh: 59,
  roaming_ac_price_per_kwh: 69,
  roaming_dc_price_per_kwh: 79,
  monthly_base_fee: 0,
  session_fee: 0,
  affiliation: 'member',
  notes: 'fixture',
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
  ...overrides,
})

/** Reads of stored tariff versions; changes are covered in the tariffTimeline suites. */
describe('planService', () => {
  beforeEach(async () => {
    await Promise.all([db.charging_plans.clear(), db.provider_plan_selections.clear()])
  })

  it('lists the versions of one user without deleted ones and with real dates', async () => {
    // Arrange: Seed a version stored with text dates, a deleted one and another user's.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'active', valid_from: '2026-01-01' as unknown as Date }),
      buildPlan({ id: 'deleted', deleted_at: utc('2026-02-01') }),
      buildPlan({ id: 'foreign', user_id: 'user-2' }),
    ])

    // Act: Load the versions.
    const plans = await getChargingPlanVersions('user-1')

    // Assert: Only the active version is returned.
    expect(plans.map((plan) => plan.id)).toEqual(['active'])
    expect(plans[0]?.valid_from).toEqual(utc('2026-01-01'))
  })

  it('returns an empty charging-plan history for no referenced plan ids', async () => {
    // Arrange: Seed unrelated history that must not leak into an unscoped read.
    await db.charging_plans.add(buildPlan({ id: 'unrelated' }))

    // Act: Request history without any session references.
    const plans = await getChargingPlanHistory('user-1', [])

    // Assert: The narrow read returns an empty successful result.
    expect(plans).toEqual([])
  })

  it('returns referenced plans and their user-scoped logical-tariff siblings', async () => {
    // Arrange: Seed one referenced deleted promotion and its complete timeline.
    const deletedPromotion = buildPlan({
      id: 'deleted-promotion',
      name: ' EnBW L ',
      valid_from: '2026-06-01' as unknown as Date,
      valid_to: '2026-07-01' as unknown as Date,
      deleted_at: '2026-08-01' as unknown as Date,
    })
    const activeSibling = buildPlan({
      id: 'active-sibling',
      name: 'enbw l',
      valid_from: '2026-07-01' as unknown as Date,
    })
    const unrelatedDeleted = buildPlan({
      id: 'unrelated-deleted',
      name: 'EnBW M',
      deleted_at: utc('2026-08-01'),
    })
    const otherUserSibling = buildPlan({
      id: 'other-user-sibling',
      user_id: 'user-2',
      name: 'ENBW L',
    })
    const otherUserReference = buildPlan({
      id: 'other-user-reference',
      user_id: 'user-2',
      provider_id: 'provider-2',
      name: 'Private tariff',
    })
    await db.charging_plans.bulkAdd([
      unrelatedDeleted,
      otherUserSibling,
      activeSibling,
      deletedPromotion,
      otherUserReference,
    ])
    await db.provider_plan_selections.add({
      id: 'selection-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      tariff_plan_id: deletedPromotion.id,
      valid_from: utc('2026-06-01'),
      valid_to: null,
      price_snapshot: { label: 'EnBW L', kWhPrice: 49 },
      created_at: utc('2026-06-01'),
      updated_at: utc('2026-06-01'),
    })

    // Act: Include duplicates, a missing id, and another user's exact id.
    const plans = await getChargingPlanHistory('user-1', [
      deletedPromotion.id,
      'missing-plan',
      deletedPromotion.id,
      otherUserReference.id,
    ])

    // Assert: Only the complete relevant user-owned logical timeline is returned.
    expect(plans.map((plan) => plan.id)).toEqual([
      'deleted-promotion',
      'active-sibling',
    ])
    expect(plans.every((plan) => plan.valid_from instanceof Date)).toBe(true)
    expect(plans[0]?.valid_to).toBeInstanceOf(Date)
    expect(plans[0]?.deleted_at).toBeInstanceOf(Date)
  })
})
