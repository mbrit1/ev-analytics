import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EVAnalyticsDB,
  db,
  type ChargingPlan,
  type ChargingSession,
  type Provider,
  type ProviderPlanSelection,
} from '../../../infra/db'
import {
  deleteLogicalTariff,
  getChargingPlanHistory,
  getChargingPlans,
  getChargingPlanVersions,
  getEffectiveChargingPlanAt,
  retireLogicalTariff,
  saveChargingPlan,
  createSuccessorTariffVersion,
  scheduleTemporaryPromotion,
  switchActivePaidTariff,
  updateCurrentTariffVersion,
  updateLogicalTariffDetails,
  updateScheduledTariffVersion,
} from './planService'
import { ProviderReferenceUnavailableError } from './providerService'
import { getLogicalTariffKey } from '../model/logicalTariffs'
import 'fake-indexeddb/auto'

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`)

const stubSystemTime = (time: string): void => {
  const SystemDate = Date

  class FixedDate extends SystemDate {
    constructor()
    constructor(value: string | number | Date)
    constructor(value?: string | number | Date) {
      super(value ?? time)
    }

    static now(): number {
      return new SystemDate(time).getTime()
    }
  }

  vi.stubGlobal('Date', FixedDate)
}

const withSystemTime = async <T>(time: string, action: () => Promise<T>): Promise<T> => {
  stubSystemTime(time)

  try {
    return await action()
  } finally {
    vi.unstubAllGlobals()
  }
}

const buildPrices = (overrides: Partial<{
  ac_price_per_kwh: number
  dc_price_per_kwh: number
  roaming_ac_price_per_kwh: number
  roaming_dc_price_per_kwh: number
  monthly_base_fee: number
  session_fee: number
}> = {}) => ({
  monthly_base_fee: 0,
  session_fee: 0,
  ...overrides,
})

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

const seedOpenBaseline = async (overrides: Partial<ChargingPlan> = {}): Promise<ChargingPlan> => {
  const baseline = buildPlan({
    id: 'baseline',
    valid_from: utc('2026-01-01'),
    valid_to: null,
    ...overrides,
  })

  await db.charging_plans.add(baseline)
  return baseline
}

const seedBaselineAndScheduledSuccessor = async (): Promise<void> => {
  await db.charging_plans.bulkAdd([
    buildPlan({ id: 'base', valid_from: utc('2026-01-01'), valid_to: utc('2026-09-01') }),
    buildPlan({ id: 'scheduled', valid_from: utc('2026-09-01'), valid_to: null, ac_price_per_kwh: 35 }),
  ])
}

const seedPromotionAndFollowingVersion = async (): Promise<void> => {
  await db.charging_plans.bulkAdd([
    buildPlan({ id: 'promotion', valid_from: utc('2026-12-01'), valid_to: utc('2027-01-01') }),
    buildPlan({ id: 'following', valid_from: utc('2027-01-01'), valid_to: null }),
  ])
}

const promotionEdit = {
  userId: 'user-1',
  providerId: 'provider-1',
  name: 'Lidl',
  currentVersionId: 'promotion',
  validFrom: utc('2026-12-01'),
  nextName: 'Lidl',
  prices: buildPrices({ ac_price_per_kwh: 39 }),
}

type SessionOverrides =
  | Partial<Extract<ChargingSession, { session_mode: 'plan' }>>
  | Partial<Extract<ChargingSession, { session_mode: 'ad_hoc' }>>

const buildSession = (overrides: SessionOverrides = {}): ChargingSession => ({
  id: crypto.randomUUID(),
  user_id: 'user-1',
  session_timestamp: utc('2026-06-01'),
  provider_id: 'provider-1',
  provider_name_snapshot: 'Lidl',
  charging_plan_name_snapshot: 'Lidl',
  charging_type: 'AC',
  kwh_billed: 10,
  total_cost: 490,
  session_mode: 'plan',
  tariff_plan_id: 'plan-1',
  applied_session_fee: 0,
  created_at: utc('2026-06-01'),
  updated_at: utc('2026-06-01'),
  ...overrides,
} as unknown as ChargingSession)

const sortedLogicalRows = (plans: ChargingPlan[]): ChargingPlan[] =>
  [...plans].sort((left, right) => {
    const providerCompare = left.provider_id.localeCompare(right.provider_id)
    if (providerCompare !== 0) {
      return providerCompare
    }

    const startCompare = left.valid_from.getTime() - right.valid_from.getTime()
    if (startCompare !== 0) {
      return startCompare
    }

    return left.name.localeCompare(right.name)
  })

const buildRetirementSnapshot = (plans: ChargingPlan[]) => plans.map((plan) => ({
  id: plan.id,
  updated_at: plan.updated_at,
  valid_from: plan.valid_from,
  valid_to: plan.valid_to ?? null,
}))

const buildRetirementInput = (
  versions: ChargingPlan[],
  overrides: Partial<{
    userId: string
    providerId: string
    name: string
    retirementDate: Date
    versionSnapshot: ReturnType<typeof buildRetirementSnapshot>
  }> = {},
) => ({
  userId: 'user-1',
  providerId: 'provider-1',
  name: 'Lidl',
  retirementDate: utc('2026-08-16'),
  versionSnapshot: buildRetirementSnapshot(versions),
  ...overrides,
})

const buildScheduledEdit = async (id = 'scheduled') => {
  const version = (await db.charging_plans.get(id))!
  return {
    userId: 'user-1',
    providerId: 'provider-1',
    name: 'Lidl',
    versionSnapshot: {
      id,
      updated_at: version.updated_at,
      valid_from: version.valid_from,
      valid_to: version.valid_to ?? null,
    },
    prices: buildPrices({ ac_price_per_kwh: 44 }),
  }
}

type PlanMutationKind =
  | 'switchActivePaidTariff'
  | 'retireLogicalTariff'
  | 'scheduleTemporaryPromotion'
  | 'updateCurrentTariffVersion'
  | 'updateScheduledTariffVersion'
  | 'createSuccessorTariffVersion'
  | 'deleteLogicalTariff'

const planMutationKinds: PlanMutationKind[] = [
  'switchActivePaidTariff',
  'retireLogicalTariff',
  'scheduleTemporaryPromotion',
  'updateCurrentTariffVersion',
  'updateScheduledTariffVersion',
  'createSuccessorTariffVersion',
  'deleteLogicalTariff',
]

const unavailableProviderStates = ['missing', 'foreign', 'soft-deleted'] as const
const unavailableProviderMutationCases = planMutationKinds.flatMap((kind) => (
  unavailableProviderStates.map((state) => [kind, state] as const)
))

const buildPlanMutation = async (kind: PlanMutationKind): Promise<(() => Promise<void>)> => {
  switch (kind) {
    case 'switchActivePaidTariff': {
      const incumbent = buildPlan({
        id: 'guard-paid-incumbent',
        name: 'Old paid tariff',
        monthly_base_fee: 499,
      })
      const candidate = buildPlan({
        id: 'guard-paid-replacement',
        name: 'New paid tariff',
        valid_from: utc('2026-08-01'),
        monthly_base_fee: 999,
      })
      await db.charging_plans.add(incumbent)
      return () => switchActivePaidTariff({ candidate, incumbentId: incumbent.id })
    }
    case 'retireLogicalTariff': {
      const current = buildPlan({ id: 'guard-retirement-current' })
      await db.charging_plans.add(current)
      const input = buildRetirementInput([current])
      return () => withSystemTime('2026-08-16T12:00:00.000Z', () => retireLogicalTariff(input))
    }
    case 'scheduleTemporaryPromotion':
      await seedOpenBaseline({ id: 'guard-promotion-baseline' })
      return () => scheduleTemporaryPromotion({
        userId: 'user-1',
        providerId: 'provider-1',
        name: 'Lidl',
        promoStart: utc('2026-08-01'),
        promoEndInclusive: utc('2026-08-02'),
        prices: buildPrices({ ac_price_per_kwh: 39 }),
      })
    case 'updateCurrentTariffVersion': {
      const current = buildPlan({ id: 'guard-current-version' })
      await db.charging_plans.add(current)
      return () => updateCurrentTariffVersion({
        userId: 'user-1',
        providerId: 'provider-1',
        name: 'Lidl',
        currentVersionId: current.id,
        validFrom: current.valid_from,
        nextName: 'Lidl Corrected',
        prices: buildPrices({ ac_price_per_kwh: 55 }),
      })
    }
    case 'updateScheduledTariffVersion':
      await seedBaselineAndScheduledSuccessor()
      return () => withSystemTime('2026-08-16T12:00:00.000Z', async () => updateScheduledTariffVersion(
        await buildScheduledEdit(),
      ))
    case 'createSuccessorTariffVersion':
      await seedOpenBaseline({ id: 'guard-successor-baseline' })
      return () => createSuccessorTariffVersion({
        userId: 'user-1',
        providerId: 'provider-1',
        name: 'Lidl',
        nextName: 'Lidl Plus',
        effectiveFrom: utc('2026-08-15'),
        prices: buildPrices({ ac_price_per_kwh: 35 }),
      })
    case 'deleteLogicalTariff': {
      const current = buildPlan({ id: 'guard-delete-version' })
      const selection: ProviderPlanSelection = {
        id: 'guard-delete-selection',
        user_id: 'user-1',
        provider_id: 'provider-1',
        tariff_plan_id: current.id,
        valid_from: current.valid_from,
        valid_to: null,
        price_snapshot: { label: 'Lidl', kWhPrice: 49 },
        created_at: current.created_at,
        updated_at: current.updated_at,
      }
      await db.charging_plans.add(current)
      await db.provider_plan_selections.add(selection)
      return () => deleteLogicalTariff({ userId: 'user-1', providerId: 'provider-1', name: 'Lidl' })
    }
  }
}

const snapshotPlanMutationState = async (): Promise<unknown[]> => Promise.all([
  db.providers.toArray(),
  db.charging_plans.toArray(),
  db.provider_plan_selections.toArray(),
  db.sync_outbox.toArray(),
])

/**
 * Test suite for charging-plan persistence and logical tariff-version services.
 *
 * Verifies local tariff writes, logical version management expectations,
 * sync outbox creation, active tariff filtering, and soft-delete behavior
 * used by offline sync.
 */
describe('planService', () => {
  beforeEach(async () => {
    // Keep local charging-plan and outbox state isolated between fake IndexedDB tests.
    await db.providers.clear()
    await db.charging_plans.clear()
    await db.provider_plan_selections.clear()
    await db.sessions.clear()
    await db.sync_outbox.clear()
    await db.providers.bulkAdd([
      {
        id: 'provider-1',
        user_id: 'user-1',
        name: 'Provider one',
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      },
      {
        id: 'provider-2',
        user_id: 'user-1',
        name: 'Provider two',
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      },
    ])
  })

  it('preserves canonical keys for duplicate, empty, distinct, and fallback display identities', () => {
    // Arrange: Use identities whose card presentation may change without changing domain ownership.
    const identities = [
      { provider_id: 'provider-1', name: '  Lidl  ' },
      { provider_id: 'provider-1', name: '' },
      { provider_id: 'provider-2', name: 'Lidl' },
      { provider_id: 'missing-provider', name: 'Fallback tariff' },
    ]

    // Act: Derive the persisted logical keys used by navigation and mutation services.
    const keys = identities.map(getLogicalTariffKey)

    // Assert: Display deduplication never conflates an empty, distinct-provider, or ID-fallback tariff.
    expect(keys).toEqual([
      'provider-1::lidl',
      'provider-1::',
      'provider-2::lidl',
      'missing-provider::fallback tariff',
    ])
  })

  it('rejects stale plan creates and updates after another runtime removes the provider', async () => {
    // Arrange: a stale editor still holds a provider reference that recovery removed elsewhere.
    const provider: Provider = {
      id: 'staged-provider',
      user_id: 'user-1',
      name: 'Staged provider',
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    }
    const existing = buildPlan({ id: 'stale-plan-update', provider_id: provider.id })
    const staleCreate = buildPlan({ id: 'stale-plan-create', provider_id: provider.id })
    await db.providers.add(provider)
    await db.charging_plans.add(existing)

    const reconciliationRuntime = new EVAnalyticsDB()
    await reconciliationRuntime.providers.delete(provider.id)
    reconciliationRuntime.close()

    // Act and Assert: neither stale mutation recreates the removed provider reference or queues sync.
    await expect(saveChargingPlan(staleCreate)).rejects.toThrow('Provider reference is unavailable')
    await expect(saveChargingPlan({ ...existing, notes: 'Edited after removal' }))
      .rejects.toThrow('Provider reference is unavailable')
    expect(await db.charging_plans.toArray()).toEqual([existing])
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it.each(unavailableProviderMutationCases)(
    'rejects %s when the referenced provider is %s before any local mutation',
    async (kind, state) => {
      // Arrange: prepare an otherwise-valid mutation, then make its provider unavailable.
      const mutate = await buildPlanMutation(kind)
      let reconciliationRuntime: EVAnalyticsDB | undefined
      if (state === 'missing') {
        reconciliationRuntime = new EVAnalyticsDB()
        await reconciliationRuntime.providers.delete('provider-1')
      } else if (state === 'foreign') {
        await db.providers.update('provider-1', { user_id: 'user-2' })
      } else {
        await db.providers.update('provider-1', { deleted_at: utc('2026-08-16') })
      }
      const before = await snapshotPlanMutationState()

      try {
        // Act and Assert: every provider-referencing workflow fails closed atomically.
        await expect(mutate()).rejects.toBeInstanceOf(ProviderReferenceUnavailableError)
        expect(await snapshotPlanMutationState()).toEqual(before)
      } finally {
        reconciliationRuntime?.close()
      }
    },
  )

  it('keeps deleting a missing logical tariff idempotent', async () => {
    // Arrange: the requested logical tariff is absent and its provider was removed concurrently.
    await db.providers.delete('provider-1')
    const before = await snapshotPlanMutationState()

    // Act and Assert: an absent logical tariff remains a safe no-op without requiring a provider.
    await expect(deleteLogicalTariff({ userId: 'user-1', providerId: 'provider-1', name: 'Lidl' }))
      .resolves.toBeUndefined()
    expect(await snapshotPlanMutationState()).toEqual(before)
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

  it('schedules a permanent successor and queues two atomic outbox mutations', async () => {
    // Arrange: Seed an open baseline logical tariff version.
    await seedOpenBaseline()

    // Act: Schedule a permanent successor starting on the requested boundary date.
    await createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextName: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      prices: buildPrices({ ac_price_per_kwh: 35 }),
    })

    // Assert: The baseline closes, the successor opens, and two outbox rows are queued atomically.
    const plans = sortedLogicalRows(await db.charging_plans.toArray())
    expect(plans).toHaveLength(2)
    expect(plans.map((plan) => [plan.valid_from.toISOString(), plan.valid_to?.toISOString() ?? null])).toEqual([
      ['2026-01-01T00:00:00.000Z', '2026-08-15T00:00:00.000Z'],
      ['2026-08-15T00:00:00.000Z', null],
    ])

    const outbox = await db.sync_outbox.toArray()
    expect(outbox).toHaveLength(2)
    expect(outbox.map((entry) => [entry.action, (entry.payload as ChargingPlan).id])).toEqual([
      ['UPDATE', 'baseline'],
      ['INSERT', plans[1]?.id],
    ])
    expect(outbox.every((entry) => entry.retry_count === 0)).toBe(true)
    expect(outbox.every((entry) => entry.last_attempt_at === undefined)).toBe(true)
    expect(outbox.every((entry) => entry.next_attempt_at === undefined)).toBe(true)
    expect(outbox.every((entry) => entry.last_error === undefined)).toBe(true)
  })

  it('creates one bounded promotion and one restored successor', async () => {
    // Arrange: Seed an open baseline logical tariff version.
    await seedOpenBaseline()

    // Act: Schedule a temporary promotion and its restored successor.
    await scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      promoStart: utc('2026-08-10'),
      promoEndInclusive: utc('2026-08-31'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })

    // Assert: The baseline closes, the promotion is bounded, and restoration reopens the original pricing.
    const plans = sortedLogicalRows(await db.charging_plans.toArray())
    expect(plans).toHaveLength(3)
    expect(plans.map((plan) => [plan.valid_from.toISOString(), plan.valid_to?.toISOString() ?? null, plan.ac_price_per_kwh])).toEqual([
      ['2026-01-01T00:00:00.000Z', '2026-08-10T00:00:00.000Z', 49],
      ['2026-08-10T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 24],
      ['2026-09-01T00:00:00.000Z', null, 49],
    ])

    expect(await db.sync_outbox.count()).toBe(3)
  })

  it('reproduces the June Lidl promo and SWM successor sequence without local overlap conflicts', async () => {
    // Arrange: Seed the prod-shaped Lidl and SWM baselines that existed before June 2026.
    await db.providers.bulkAdd([
      {
        id: 'provider-lidl',
        user_id: 'user-1',
        name: 'Lidl',
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      },
      {
        id: 'provider-swm',
        user_id: 'user-1',
        name: 'SWM',
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      },
    ])
    await db.charging_plans.bulkAdd([
      buildPlan({
        id: 'lidl-baseline',
        provider_id: 'provider-lidl',
        name: 'Lidl',
        valid_from: utc('2026-01-01'),
        valid_to: null,
        ac_price_per_kwh: 49,
      }),
      buildPlan({
        id: 'swm-baseline',
        provider_id: 'provider-swm',
        name: 'SWM',
        valid_from: utc('2026-01-01'),
        valid_to: null,
        ac_price_per_kwh: 59,
      }),
    ])

    // Act: Queue the Lidl June promo/restoration and the SWM July AC price change.
    await scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-lidl',
      name: 'Lidl',
      promoStart: utc('2026-06-01'),
      promoEndInclusive: utc('2026-06-30'),
      prices: buildPrices({ ac_price_per_kwh: 39 }),
    })
    await createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-swm',
      name: 'SWM',
      nextName: 'SWM',
      effectiveFrom: utc('2026-07-01'),
      prices: buildPrices({ ac_price_per_kwh: 65 }),
    })

    // Assert: Local logical versions are split into non-overlapping half-open ranges.
    const versions = sortedLogicalRows(await getChargingPlanVersions('user-1'))
    expect(
      versions.map((plan) => [
        plan.provider_id,
        plan.name,
        plan.valid_from.toISOString(),
        plan.valid_to?.toISOString() ?? null,
        plan.ac_price_per_kwh,
      ])
    ).toEqual([
      ['provider-lidl', 'Lidl', '2026-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 49],
      ['provider-lidl', 'Lidl', '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 39],
      ['provider-lidl', 'Lidl', '2026-07-01T00:00:00.000Z', null, 49],
      ['provider-swm', 'SWM', '2026-01-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 59],
      ['provider-swm', 'SWM', '2026-07-01T00:00:00.000Z', null, 65],
    ])

    // Assert: The local outbox records the expected five remote mutations with fresh retry metadata.
    const outbox = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(outbox).toHaveLength(5)
    expect(
      outbox.map((entry) => {
        const payload = entry.payload as ChargingPlan
        return [
          entry.action,
          payload.provider_id,
          payload.name,
          payload.valid_from.toISOString(),
          payload.valid_to?.toISOString() ?? null,
          payload.ac_price_per_kwh,
        ]
      })
    ).toEqual([
      ['UPDATE', 'provider-lidl', 'Lidl', '2026-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 49],
      ['INSERT', 'provider-lidl', 'Lidl', '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 39],
      ['INSERT', 'provider-lidl', 'Lidl', '2026-07-01T00:00:00.000Z', null, 49],
      ['UPDATE', 'provider-swm', 'SWM', '2026-01-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 59],
      ['INSERT', 'provider-swm', 'SWM', '2026-07-01T00:00:00.000Z', null, 65],
    ])
    expect(outbox.every((entry) => entry.retry_count === 0)).toBe(true)
    expect(outbox.every((entry) => entry.last_attempt_at === undefined)).toBe(true)
    expect(outbox.every((entry) => entry.next_attempt_at === undefined)).toBe(true)
    expect(outbox.every((entry) => entry.last_error === undefined)).toBe(true)
  })

  it('schedules a promotion when persisted rows were hydrated from ISO strings', async () => {
    // Arrange: Seed a baseline row the way mock sync can hydrate it from JSON.
    await db.charging_plans.add({
      ...buildPlan({
        id: 'baseline',
        valid_from: utc('2026-01-01'),
        valid_to: null,
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      }),
      valid_from: '2026-01-01T00:00:00.000Z' as unknown as Date,
      created_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
      updated_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
    })

    // Act: Schedule a temporary promotion against the hydrated baseline row.
    await scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      promoStart: utc('2026-08-10'),
      promoEndInclusive: utc('2026-08-31'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })

    // Assert: String-backed rows are normalized before version arithmetic runs.
    const plans = sortedLogicalRows(await getChargingPlanVersions('user-1'))
    expect(plans.map((plan) => [plan.valid_from.toISOString(), plan.valid_to?.toISOString() ?? null, plan.ac_price_per_kwh])).toEqual([
      ['2026-01-01T00:00:00.000Z', '2026-08-10T00:00:00.000Z', 49],
      ['2026-08-10T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 24],
      ['2026-09-01T00:00:00.000Z', null, 49],
    ])
  })

  it('saves a new tariff when an existing logical version was hydrated from ISO strings', async () => {
    // Arrange: Seed an existing tariff row using serialized date fields from local sync.
    await db.charging_plans.add({
      ...buildPlan({
        id: 'existing-plan',
        name: 'Serialized Tariff',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-03-01'),
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      }),
      valid_from: '2026-01-01T00:00:00.000Z' as unknown as Date,
      valid_to: '2026-03-01T00:00:00.000Z' as unknown as Date,
      created_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
      updated_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
    })

    // Act: Save a non-overlapping successor for the same provider and name.
    await saveChargingPlan(buildPlan({
      id: 'new-plan',
      name: 'Serialized Tariff',
      valid_from: utc('2026-03-01'),
      valid_to: null,
      ac_price_per_kwh: 35,
    }))

    // Assert: The save path hydrates existing date strings before overlap checks.
    const plans = sortedLogicalRows(await getChargingPlanVersions('user-1'))
    expect(plans).toHaveLength(2)
    expect(plans.map((plan) => [plan.id, plan.valid_from.toISOString(), plan.valid_to?.toISOString() ?? null])).toEqual([
      ['existing-plan', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'],
      ['new-plan', '2026-03-01T00:00:00.000Z', null],
    ])
  })

  it('getEffectiveChargingPlanAt resolves both sides of a boundary', async () => {
    // Arrange: Seed adjacent versions that meet at a half-open boundary.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'base', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'next', valid_from: utc('2026-08-15'), valid_to: null, ac_price_per_kwh: 35 }),
    ])

    // Act: Resolve the effective version before and on the boundary date.
    const beforeBoundary = await getEffectiveChargingPlanAt('user-1', 'provider-1', 'Lidl', utc('2026-08-14'))
    const onBoundary = await getEffectiveChargingPlanAt('user-1', 'provider-1', 'Lidl', utc('2026-08-15'))

    // Assert: The effective version switches exactly at the successor start date.
    expect(beforeBoundary?.id).toBe('base')
    expect(onBoundary?.id).toBe('next')
  })

  it('rejects a permanent change before an existing scheduled version without writing', async () => {
    // Arrange: Seed a baseline plus a future scheduled successor.
    await seedBaselineAndScheduledSuccessor()
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: A conflicting permanent change is rejected and writes nothing.
    await expect(createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextName: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })).rejects.toThrow(/already (scheduled for|starts on) 01 Sept? 2026/)

    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a promotion crossed by a scheduled version without writing', async () => {
    // Arrange: Seed a baseline plus a future scheduled successor that lands inside the promotion window.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'base', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-20') }),
      buildPlan({ id: 'scheduled', valid_from: utc('2026-08-20'), valid_to: null, ac_price_per_kwh: 35 }),
    ])
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: A crossed promotion window is rejected atomically.
    await expect(scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      promoStart: utc('2026-08-10'),
      promoEndInclusive: utc('2026-08-31'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })).rejects.toThrow('Cannot schedule promotion because version starting 2026-08-20 already exists')

    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a promotion when a version starts exactly on the restore boundary', async () => {
    // Arrange: Seed a baseline plus a future version that starts exactly when restoration would begin.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'base', valid_from: utc('2026-01-01'), valid_to: utc('2026-09-01') }),
      buildPlan({ id: 'scheduled', valid_from: utc('2026-09-01'), valid_to: null, ac_price_per_kwh: 35 }),
    ])
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: The restore boundary is still part of the forbidden range.
    await expect(scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      promoStart: utc('2026-08-10'),
      promoEndInclusive: utc('2026-08-31'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })).rejects.toThrow('Cannot schedule promotion because version starting 2026-09-01 already exists')

    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a promotion that would outlive a bounded baseline with no restoration window', async () => {
    // Arrange: Seed a bounded baseline that ends before promotion restoration could begin.
    await db.charging_plans.add(
      buildPlan({ id: 'base', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-20') })
    )
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: Promotions must leave time to restore the original baseline before it ends.
    await expect(withSystemTime('2026-08-01T12:00:00.000Z', () => scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      promoStart: utc('2026-08-10'),
      promoEndInclusive: utc('2026-08-31'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    }))).rejects.toThrow('Promotion must leave time to restore the baseline before it ends')

    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects permanent effectiveFrom equal to the baseline first day', async () => {
    // Arrange: Seed the baseline version that would otherwise be split.
    await seedOpenBaseline({ id: 'base' })

    // Act/Assert: Scheduling on the baseline start date is invalid.
    await expect(createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextName: 'Lidl',
      effectiveFrom: utc('2026-01-01'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })).rejects.toThrow('A tariff version already starts on 01 Jan 2026. Pick a later start date.')
    expect(await db.charging_plans.count()).toBe(1)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects promotion end before start', async () => {
    // Arrange: Seed a baseline version for the promotion attempt.
    await seedOpenBaseline({ id: 'base' })

    // Act/Assert: Promotion end must not precede its start.
    await expect(scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      promoStart: utc('2026-08-10'),
      promoEndInclusive: utc('2026-08-09'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })).rejects.toThrow('promoEndInclusive must be on or after promoStart')
    expect(await db.charging_plans.count()).toBe(1)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects promotion start equal to the baseline first day', async () => {
    // Arrange: Seed a baseline version for the promotion attempt.
    await seedOpenBaseline({ id: 'base' })

    // Act/Assert: Promotions require a preceding persisted baseline before the promo starts.
    await expect(scheduleTemporaryPromotion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      promoStart: utc('2026-01-01'),
      promoEndInclusive: utc('2026-01-05'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })).rejects.toThrow('promoStart must be after the current baseline start date')
    expect(await db.charging_plans.count()).toBe(1)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects invalid money in logical mutations', async () => {
    // Arrange: Seed a baseline version for the mutation attempt.
    await seedOpenBaseline({ id: 'base' })

    // Act/Assert: Logical mutation pricing enforces non-negative cents values.
    await expect(createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextName: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      prices: buildPrices({ ac_price_per_kwh: -1 }),
    })).rejects.toThrow('ac_price_per_kwh must be non-negative')
    expect(await db.charging_plans.count()).toBe(1)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects non-integer money in logical mutations', async () => {
    // Arrange: Seed a baseline version for the mutation attempt.
    await seedOpenBaseline({ id: 'base' })

    // Act/Assert: Logical mutation pricing still enforces integer cents validation.
    await expect(createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextName: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      prices: buildPrices({ ac_price_per_kwh: 24.5 }),
    })).rejects.toThrow('ac_price_per_kwh must be an integer number of cents')
    expect(await db.charging_plans.count()).toBe(1)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects missing baseline', async () => {
    // Arrange: Leave the logical tariff timeline empty.

    // Act/Assert: Missing baseline versions are rejected before any write.
    await expect(createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextName: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      prices: buildPrices({ ac_price_per_kwh: 24 }),
    })).rejects.toThrow('This tariff is not active on 15 Aug 2026. Pick a start date within its validity.')
    expect(await db.charging_plans.count()).toBe(0)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rolls back logical tariff writes when queueing an atomic mutation fails', async () => {
    // Arrange: Seed a baseline and force the first outbox write to fail mid-transaction.
    await seedOpenBaseline({ id: 'base' })
    const plansBefore = await db.charging_plans.toArray()
    const addSpy = vi.spyOn(db.sync_outbox, 'add').mockRejectedValueOnce(new Error('outbox failure'))

    // Act/Assert: The logical mutation rejects and leaves both plans and outbox unchanged.
    await expect(createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextName: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      prices: buildPrices({ ac_price_per_kwh: 35 }),
    })).rejects.toThrow('outbox failure')

    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)

    addSpy.mockRestore()
  })

  it('switches one earlier paid tariff at the candidate start boundary', async () => {
    // Arrange: Seed one open paid incumbent and prepare its paid replacement.
    const incumbent = await seedOpenBaseline({
      id: 'paid-incumbent',
      name: 'Old paid tariff',
      monthly_base_fee: 499,
    })
    const candidate = buildPlan({
      id: 'paid-replacement',
      name: 'New paid tariff',
      valid_from: utc('2026-08-01'),
      monthly_base_fee: 999,
    })

    // Act: Confirm the one unambiguous forward switch.
    await switchActivePaidTariff({
      candidate,
      incumbentId: incumbent.id,
    })

    // Assert: The incumbent closes at the half-open boundary before the replacement is inserted.
    const plans = sortedLogicalRows(await db.charging_plans.toArray())
    expect(plans.map((plan) => [
      plan.id,
      plan.valid_from.toISOString(),
      plan.valid_to?.toISOString() ?? null,
    ])).toEqual([
      ['paid-incumbent', '2026-01-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'],
      ['paid-replacement', '2026-08-01T00:00:00.000Z', null],
    ])
    const outbox = await db.sync_outbox.toArray()
    expect(outbox.map((entry) => [entry.action, (entry.payload as ChargingPlan).id])).toEqual([
      ['UPDATE', 'paid-incumbent'],
      ['INSERT', 'paid-replacement'],
    ])
  })

  it('rejects a paid switch that would rewrite a fully retired incumbent', async () => {
    // Arrange: Preserve one paid timeline that ended before today and prepare an overlapping historical clone.
    const retiredIncumbent = buildPlan({
      id: 'retired-paid-incumbent',
      name: 'Retired paid tariff',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-07-01'),
      monthly_base_fee: 499,
    })
    const candidate = buildPlan({
      id: 'historical-paid-clone',
      name: retiredIncumbent.name,
      valid_from: utc('2026-04-01'),
      valid_to: null,
      monthly_base_fee: 999,
    })
    await db.charging_plans.add(retiredIncumbent)
    const plansBefore = await db.charging_plans.toArray()

    // Act: Attempt the forward-switch path after the incumbent timeline is fully retired.
    const switchTariff = withSystemTime('2026-08-16T12:00:00.000Z', () => switchActivePaidTariff({
      candidate,
      incumbentId: retiredIncumbent.id,
    }))

    // Assert: Historical immutability wins over overlap confirmation and nothing is queued.
    await expect(switchTariff).rejects.toThrow('Cannot modify a retired logical tariff')
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects an invalid paid replacement interval before changing the incumbent or outbox', async () => {
    // Arrange: Seed one paid incumbent and preserve the state before the invalid switch attempt.
    const incumbent = await seedOpenBaseline({
      id: 'paid-incumbent',
      name: 'Old paid tariff',
      monthly_base_fee: 499,
    })
    const plansBefore = await db.charging_plans.toArray()

    // Act: Attempt to replace it with a tariff whose end precedes its start.
    const switchTariff = switchActivePaidTariff({
      candidate: buildPlan({
        id: 'invalid-paid-replacement',
        name: 'New paid tariff',
        valid_from: utc('2026-08-01'),
        valid_to: utc('2026-07-01'),
        monthly_base_fee: 999,
      }),
      incumbentId: incumbent.id,
    })

    // Assert: Validation rejects before the incumbent closure or either queued mutation persists.
    await expect(switchTariff).rejects.toThrow('valid_to must be on or after valid_from')
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a paid switch when multiple existing paid tariffs overlap the candidate', async () => {
    // Arrange: Seed inconsistent paid history with two incumbents.
    await db.charging_plans.bulkAdd([
      buildPlan({
        id: 'paid-incumbent-a',
        name: 'Paid incumbent A',
        monthly_base_fee: 499,
      }),
      buildPlan({
        id: 'paid-incumbent-b',
        name: 'Paid incumbent B',
        valid_from: utc('2026-02-01'),
        monthly_base_fee: 799,
      }),
    ])
    const plansBefore = await db.charging_plans.toArray()

    // Act: Attempt to choose one incumbent while another conflict remains.
    const switchTariff = switchActivePaidTariff({
      candidate: buildPlan({
        id: 'paid-replacement',
        name: 'New paid tariff',
        valid_from: utc('2026-08-01'),
        monthly_base_fee: 999,
      }),
      incumbentId: 'paid-incumbent-a',
    })

    // Assert: Ambiguous history requires manual repair and remains unchanged.
    await expect(switchTariff).rejects.toThrow(
      'Paid tariff switch requires one earlier active paid tariff; correct the existing tariff dates',
    )
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rolls back both paid switch mutations when queueing fails', async () => {
    // Arrange: Seed one incumbent and force its outbox update to fail.
    const incumbent = await seedOpenBaseline({
      id: 'paid-incumbent',
      name: 'Old paid tariff',
      monthly_base_fee: 499,
    })
    const plansBefore = await db.charging_plans.toArray()
    const addSpy = vi.spyOn(db.sync_outbox, 'add').mockRejectedValueOnce(new Error('outbox failure'))

    try {
      // Act: Attempt the otherwise valid paid switch.
      const switchTariff = switchActivePaidTariff({
        candidate: buildPlan({
          id: 'paid-replacement',
          name: 'New paid tariff',
          valid_from: utc('2026-08-01'),
          monthly_base_fee: 999,
        }),
        incumbentId: incumbent.id,
      })

      // Assert: Neither tariff nor outbox changes survive the failed transaction.
      await expect(switchTariff).rejects.toThrow('outbox failure')
      expect(await db.charging_plans.toArray()).toEqual(plansBefore)
      expect(await db.sync_outbox.count()).toBe(0)
    } finally {
      addSpy.mockRestore()
    }
  })

  it('updates the current version in place when valid_from is unchanged', async () => {
    // Arrange: Seed one open logical tariff baseline and a historical session snapshot.
    await seedOpenBaseline({ id: 'baseline', name: 'Lidl' })
    await db.sessions.add(buildSession({
      id: 'session-1',
      tariff_plan_id: 'baseline',
      charging_plan_name_snapshot: 'Lidl',
    }))

    // Act: Update the current version without changing its original start date.
    await updateCurrentTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      currentVersionId: 'baseline',
      validFrom: utc('2026-01-01'),
      nextName: 'Lidl Corrected',
      prices: buildPrices({
        ac_price_per_kwh: 55,
        dc_price_per_kwh: 65,
        roaming_ac_price_per_kwh: 75,
        roaming_dc_price_per_kwh: 85,
      }),
      affiliation: 'member plus',
      notes: 'updated current version',
    })

    // Assert: The current row id is preserved, no successor row is created, and the session snapshot stays unchanged.
    const plans = sortedLogicalRows(await getChargingPlans('user-1'))
    expect(plans).toHaveLength(1)
    expect(plans[0]?.id).toBe('baseline')
    expect(plans[0]?.name).toBe('Lidl Corrected')
    expect(plans[0]?.ac_price_per_kwh).toBe(55)
    expect(plans[0]?.affiliation).toBe('member plus')
    expect(plans[0]?.notes).toBe('updated current version')
    expect(await db.sync_outbox.count()).toBe(1)
    expect((await db.sessions.get('session-1'))?.charging_plan_name_snapshot).toBe('Lidl')
  })

  it('preserves existing affiliation and notes when current-version fields are omitted', async () => {
    // Arrange: Seed one open logical tariff baseline with descriptive metadata.
    await seedOpenBaseline({
      id: 'baseline',
      name: 'Lidl',
      affiliation: 'member',
      notes: 'keep me',
    })

    // Act: Update only the current version pricing and name.
    await updateCurrentTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      currentVersionId: 'baseline',
      validFrom: utc('2026-01-01'),
      nextName: 'Lidl Corrected',
      prices: buildPrices({
        ac_price_per_kwh: 55,
        dc_price_per_kwh: 65,
        roaming_ac_price_per_kwh: 75,
        roaming_dc_price_per_kwh: 85,
      }),
    })

    // Assert: Omitted descriptive fields are preserved on the current version.
    const [plan] = sortedLogicalRows(await getChargingPlanVersions('user-1'))
    expect(plan?.affiliation).toBe('member')
    expect(plan?.notes).toBe('keep me')
  })

  it('updates valid_to when editing the current tariff version', async () => {
    // Arrange: Seed an open logical tariff baseline.
    await seedOpenBaseline({ id: 'baseline', valid_from: utc('2026-01-01'), valid_to: null })

    // Act: Save a current-version edit with an explicit end date.
    await updateCurrentTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      currentVersionId: 'baseline',
      validFrom: utc('2026-01-01'),
      validTo: utc('2026-12-31'),
      nextName: 'Lidl',
      prices: buildPrices({ ac_price_per_kwh: 55 }),
    })

    // Assert: The edited current row persists the submitted validity end date.
    const [plan] = sortedLogicalRows(await getChargingPlanVersions('user-1'))
    expect(plan?.valid_to?.toISOString()).toBe('2026-12-31T00:00:00.000Z')
  })

  it.each([
    ['ends before the next version starts', utc('2026-12-26')],
    ['runs into the next version', utc('2027-01-11')],
    ['is cleared', null],
  ])('refuses a current-version end date that %s and writes nothing', async (_case, validTo) => {
    // Arrange: Seed a promotion that the following prices directly succeed.
    await seedPromotionAndFollowingVersion()
    const plansBefore = await db.charging_plans.toArray()

    // Act: Try to move the promotion's end away from the next version's start.
    const update = updateCurrentTariffVersion({ ...promotionEdit, validTo })

    // Assert: The refusal names both dates and nothing reaches Dexie or the outbox.
    await expect(update).rejects.toThrow(
      'Upcoming prices start on 01 Jan 2027. Keep Valid to as it is, or set it to 31 Dec 2026.',
    )
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('refuses a rename whose new end date overlaps a tariff with that name', async () => {
    // Arrange: A bounded tariff with nothing after it, and another name starting later.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'promotion', valid_from: utc('2026-12-01'), valid_to: utc('2027-01-01') }),
      buildPlan({ id: 'other', name: 'Lidl Plus', valid_from: utc('2027-02-01') }),
    ])

    // Act: Rename onto that tariff while clearing the end date.
    const update = updateCurrentTariffVersion({ ...promotionEdit, nextName: 'Lidl Plus', validTo: null })

    // Assert: The overlap is refused and nothing is written.
    await expect(update).rejects.toThrow('Tariff identity overlaps')
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('edits promotion prices when the end date is unchanged', async () => {
    // Arrange: Seed a promotion that the following prices directly succeed.
    await seedPromotionAndFollowingVersion()

    // Act: Reprice the promotion and resubmit its existing end date.
    await updateCurrentTariffVersion({ ...promotionEdit, validTo: utc('2027-01-01') })

    // Assert: Only the promotion is repriced and the boundary stays put.
    expect(await db.charging_plans.get('promotion')).toMatchObject({
      ac_price_per_kwh: 39,
      valid_to: utc('2027-01-01'),
    })
    expect(await db.charging_plans.get('following')).toMatchObject({ valid_from: utc('2027-01-01') })
  })

  it('sets, changes and clears the end date when no version follows', async () => {
    // Arrange: Seed an open-ended baseline with nothing after it.
    await seedOpenBaseline({ id: 'promotion', valid_from: utc('2026-12-01') })
    const storedEnd = async () => (await db.charging_plans.get('promotion'))?.valid_to

    // Act and Assert: Each end date edit is persisted as submitted.
    await updateCurrentTariffVersion({ ...promotionEdit, validTo: utc('2027-01-01') })
    expect(await storedEnd()).toEqual(utc('2027-01-01'))
    await updateCurrentTariffVersion({ ...promotionEdit, validTo: utc('2027-02-01') })
    expect(await storedEnd()).toEqual(utc('2027-02-01'))
    await updateCurrentTariffVersion({ ...promotionEdit, validTo: null })
    expect(await storedEnd()).toBeNull()
  })

  it('edits a scheduled version in place while preserving siblings, boundaries, metadata, and sessions', async () => {
    // Arrange: Seed a current version, a scheduled successor, and a historical session.
    await seedBaselineAndScheduledSuccessor()
    const base = await db.charging_plans.get('base')
    await db.sessions.add(buildSession({ id: 'session-1', tariff_plan_id: 'base' }))
    const session = await db.sessions.get('session-1')
    const input = await buildScheduledEdit()

    // Act: Reprice only the scheduled version.
    await withSystemTime('2026-08-31T23:59:00.000Z', () => updateScheduledTariffVersion(input))

    // Assert: One row and one complete outbox payload change; cleared prices become unavailable.
    expect(await db.charging_plans.count()).toBe(2)
    expect(await db.charging_plans.get('base')).toEqual(base)
    expect(await db.sessions.get('session-1')).toEqual(session)
    const updated = await db.charging_plans.get('scheduled')
    expect(updated).toMatchObject({
      name: 'Lidl', valid_from: utc('2026-09-01'), valid_to: null,
      ac_price_per_kwh: 44, affiliation: 'member', notes: 'fixture',
    })
    expect(updated?.dc_price_per_kwh).toBeUndefined()
    const outbox = await db.sync_outbox.toArray()
    expect(outbox).toHaveLength(1)
    expect(outbox[0]).toMatchObject({ table_name: 'charging_plans', action: 'UPDATE', payload: { id: 'scheduled', ac_price_per_kwh: 44 } })
  })

  it('queues a scheduled edit after the still-pending insert of the same version', async () => {
    // Arrange: Schedule a promotion offline so its restoration insert has not synced.
    await seedOpenBaseline({ id: 'base' })
    await scheduleTemporaryPromotion({
      userId: 'user-1', providerId: 'provider-1', name: 'Lidl',
      promoStart: utc('2026-12-01'), promoEndInclusive: utc('2026-12-31'),
      prices: buildPrices({ ac_price_per_kwh: 29 }),
    })
    const restoration = (await db.charging_plans.toArray()).find((plan) => plan.valid_from.getTime() === utc('2027-01-01').getTime())!

    // Act: Edit the restoration before anything is uploaded.
    const input = await buildScheduledEdit(restoration.id)
    await withSystemTime('2026-12-22T12:00:00.000Z', () => updateScheduledTariffVersion(input))

    // Assert: Replay inserts the version before applying its update.
    const actions = (await db.sync_outbox.orderBy('id').toArray())
      .filter((entry) => entry.payload.id === restoration.id)
      .map((entry) => entry.action)
    expect(actions).toEqual(['INSERT', 'UPDATE'])
  })

  it('rejects started, stale, missing, and foreign scheduled edits without writes', async () => {
    // Arrange: Capture valid input and derive each way it can stop being valid.
    await seedBaselineAndScheduledSuccessor()
    const input = await buildScheduledEdit()
    const before = await snapshotPlanMutationState()
    const editAt = (time: string, overrides: Partial<typeof input> = {}) => (
      withSystemTime(time, () => updateScheduledTariffVersion({ ...input, ...overrides }))
    )

    // Act/Assert: Every rejected edit explains itself and leaves local state untouched.
    await expect(editAt('2026-09-01T00:00:00.000Z')).rejects.toThrow('already started')
    await expect(editAt('2026-08-16T12:00:00.000Z', {
      versionSnapshot: { ...input.versionSnapshot, updated_at: utc('2025-01-01') },
    })).rejects.toThrow('changed since you opened it')
    await expect(editAt('2026-08-16T12:00:00.000Z', {
      versionSnapshot: { ...input.versionSnapshot, id: 'gone' },
    })).rejects.toThrow('no longer exists')
    await expect(editAt('2026-08-16T12:00:00.000Z', { userId: 'user-2' })).rejects.toThrow()
    expect(await snapshotPlanMutationState()).toEqual(before)
  })

  it('rejects a scheduled edit whose new base fee overlaps another paid tariff', async () => {
    // Arrange: Another paid tariff of the provider covers the scheduled period.
    await seedBaselineAndScheduledSuccessor()
    await db.charging_plans.add(buildPlan({ id: 'paid', name: 'Paid', monthly_base_fee: 499 }))
    const input = await buildScheduledEdit()

    // Act/Assert: The provider-level paid invariant still applies.
    await expect(withSystemTime('2026-08-16T12:00:00.000Z', () => updateScheduledTariffVersion({
      ...input, prices: buildPrices({ monthly_base_fee: 999 }),
    }))).rejects.toThrow('Paid tariff validity overlaps')
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rolls back a scheduled edit when queueing it fails', async () => {
    // Arrange: Force the outbox write to fail after the plan write.
    await seedBaselineAndScheduledSuccessor()
    const input = await buildScheduledEdit()
    const before = await snapshotPlanMutationState()
    const addSpy = vi.spyOn(db.sync_outbox, 'add').mockRejectedValueOnce(new Error('outbox failure'))

    // Act/Assert: Plan and outbox stay consistent.
    await expect(withSystemTime('2026-08-16T12:00:00.000Z', () => updateScheduledTariffVersion(input)))
      .rejects.toThrow('outbox failure')
    expect(await snapshotPlanMutationState()).toEqual(before)
    addSpy.mockRestore()
  })

  it('points a duplicate-date successor at the scheduled edit but still accepts a later free date', async () => {
    // Arrange: One update is already scheduled for September.
    await seedBaselineAndScheduledSuccessor()
    const scheduleAt = (date: string) => withSystemTime('2026-08-16T12:00:00.000Z', () => createSuccessorTariffVersion({
      userId: 'user-1', providerId: 'provider-1', name: 'Lidl', nextName: 'Lidl',
      effectiveFrom: utc(date), prices: buildPrices({ ac_price_per_kwh: 24 }),
    }))

    // Act/Assert: The occupied date is refused with a next step; a new date succeeds.
    await expect(scheduleAt('2026-09-01')).rejects.toThrow('Edit scheduled tariff')
    expect(await db.charging_plans.count()).toBe(2)
    await scheduleAt('2026-10-01')
    expect(await db.charging_plans.count()).toBe(3)
  })

  it('creates a successor when valid_from changes', async () => {
    // Arrange: Seed an open logical tariff baseline.
    await seedOpenBaseline({ id: 'baseline', valid_from: utc('2026-01-01'), valid_to: null })

    // Act: Move the next tariff version boundary forward.
    await createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      nextName: 'Lidl Plus',
      prices: buildPrices({ ac_price_per_kwh: 35 }),
      affiliation: 'vip',
      notes: 'renamed successor',
    })

    // Assert: The baseline closes and a renamed successor opens on the requested date.
    const plans = sortedLogicalRows(await db.charging_plans.toArray())
    expect(plans).toHaveLength(2)
    expect(plans[0]?.id).toBe('baseline')
    expect(plans[0]?.valid_to?.toISOString()).toBe('2026-08-15T00:00:00.000Z')
    expect(plans[1]?.id).not.toBe('baseline')
    expect(plans[1]?.name).toBe('Lidl Plus')
    expect(plans[1]?.valid_from.toISOString()).toBe('2026-08-15T00:00:00.000Z')
    expect(plans[1]?.affiliation).toBe('vip')
    expect(plans[1]?.notes).toBe('renamed successor')
  })

  it('uses submitted valid_to when creating a successor tariff version', async () => {
    // Arrange: Seed an open logical tariff baseline.
    await seedOpenBaseline({ id: 'baseline', valid_from: utc('2026-01-01'), valid_to: null })

    // Act: Create a successor with an explicit end date from the unified edit form.
    await createSuccessorTariffVersion({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      effectiveFrom: utc('2026-08-15'),
      validTo: utc('2026-12-31'),
      nextName: 'Lidl Plus',
      prices: buildPrices({ ac_price_per_kwh: 35 }),
    })

    // Assert: The successor receives the submitted validity end instead of silently staying open.
    const plans = sortedLogicalRows(await db.charging_plans.toArray())
    expect(plans[1]?.valid_to?.toISOString()).toBe('2026-12-31T00:00:00.000Z')
  })

  it('updates provider, name, affiliation, and notes on every version', async () => {
    // Arrange: Seed a logical tariff timeline with two versions.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'base', provider_id: 'provider-1', name: 'Lidl', affiliation: 'member', notes: 'old', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'next', provider_id: 'provider-1', name: 'Lidl', affiliation: 'member', notes: 'old', valid_from: utc('2026-08-15'), valid_to: null }),
    ])

    // Act: Change the logical tariff identity details.
    await updateLogicalTariffDetails({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextProviderId: 'provider-2',
      nextName: 'Lidl Plus',
      affiliation: 'vip',
      notes: 'updated',
    })

    // Assert: Every version is updated consistently and each row is queued for sync.
    const plans = sortedLogicalRows(await db.charging_plans.toArray())
    expect(plans).toHaveLength(2)
    expect(plans.every((plan) => plan.provider_id === 'provider-2')).toBe(true)
    expect(plans.every((plan) => plan.name === 'Lidl Plus')).toBe(true)
    expect(plans.every((plan) => plan.affiliation === 'vip')).toBe(true)
    expect(plans.every((plan) => plan.notes === 'updated')).toBe(true)
    expect(await db.sync_outbox.count()).toBe(2)
  })

  it('preserves existing affiliation and notes when omitted from logical detail updates', async () => {
    // Arrange: Seed a logical tariff timeline with existing descriptive fields.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'base', provider_id: 'provider-1', name: 'Lidl', affiliation: 'member', notes: 'keep me', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'next', provider_id: 'provider-1', name: 'Lidl', affiliation: 'member', notes: 'keep me', valid_from: utc('2026-08-15'), valid_to: null }),
    ])

    // Act: Change only the logical tariff identity fields.
    await updateLogicalTariffDetails({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextProviderId: 'provider-2',
      nextName: 'Lidl Plus',
    })

    // Assert: Omitted descriptive fields remain unchanged on every version.
    const plans = sortedLogicalRows(await db.charging_plans.toArray())
    expect(plans).toHaveLength(2)
    expect(plans.every((plan) => plan.provider_id === 'provider-2')).toBe(true)
    expect(plans.every((plan) => plan.name === 'Lidl Plus')).toBe(true)
    expect(plans.every((plan) => plan.affiliation === 'member')).toBe(true)
    expect(plans.every((plan) => plan.notes === 'keep me')).toBe(true)
  })

  it('rejects changing identity to one that overlaps an existing logical tariff with no writes', async () => {
    // Arrange: Seed source versions and an overlapping destination logical tariff.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'source', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: null }),
      buildPlan({ id: 'destination', provider_id: 'provider-2', name: 'Lidl Plus', valid_from: utc('2026-06-01'), valid_to: null }),
    ])
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: Overlapping destination periods block the identity move.
    await expect(updateLogicalTariffDetails({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextProviderId: 'provider-2',
      nextName: 'Lidl Plus',
      affiliation: 'vip',
      notes: 'updated',
    })).rejects.toThrow('Tariff identity overlaps an existing active logical tariff for provider-2::lidl plus')

    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('deleting a logical tariff soft-deletes all versions', async () => {
    // Arrange: Seed two logical tariff versions plus unrelated tariffs and sessions.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'target-base', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'target-next', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-08-15'), valid_to: null }),
      buildPlan({ id: 'other', provider_id: 'provider-9', name: 'Other Plan', valid_from: utc('2026-01-01'), valid_to: null }),
    ])
    await db.sessions.bulkAdd([
      buildSession({ id: 'session-1', tariff_plan_id: 'target-base' }),
      buildSession({ id: 'session-2', provider_id: 'provider-9', provider_name_snapshot: 'Other Provider', charging_plan_name_snapshot: 'Other Plan', tariff_plan_id: 'other' }),
    ])

    // Act: Delete the logical tariff identity.
    await deleteLogicalTariff({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
    })

    // Assert: Every target version is soft-deleted, unrelated data stays untouched, and each delete is queued.
    const targetPlans = sortedLogicalRows((await db.charging_plans.toArray()).filter((plan) => plan.provider_id === 'provider-1'))
    expect(targetPlans).toHaveLength(2)
    expect(targetPlans.every((plan) => plan.deleted_at instanceof Date)).toBe(true)
    expect(targetPlans[0]?.updated_at.toISOString()).toBe(targetPlans[1]?.updated_at.toISOString())
    expect(targetPlans[0]?.deleted_at?.toISOString()).toBe(targetPlans[1]?.deleted_at?.toISOString())
  })

  it('soft-deletes a logical tariff even when one stored version is legacy-invalid', async () => {
    // Arrange: Seed one legacy-invalid version and one valid successor for the same logical tariff.
    await db.charging_plans.bulkAdd([
      {
        ...buildPlan({
          id: 'target-invalid',
          provider_id: 'provider-1',
          name: 'Lidl',
          valid_from: utc('2026-01-01'),
          valid_to: utc('2026-08-15'),
        }),
        ac_price_per_kwh: undefined,
        dc_price_per_kwh: undefined,
        roaming_ac_price_per_kwh: undefined,
        roaming_dc_price_per_kwh: undefined,
        monthly_base_fee: 0,
        session_fee: 0,
      },
      buildPlan({ id: 'target-next', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-08-15'), valid_to: null }),
    ])

    // Act: Delete the logical tariff identity.
    await deleteLogicalTariff({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
    })

    // Assert: Both versions are still soft-deleted and delete outbox rows are queued.
    const targetPlans = sortedLogicalRows((await db.charging_plans.toArray()).filter((plan) => plan.provider_id === 'provider-1'))
    expect(targetPlans).toHaveLength(2)
    expect(targetPlans.every((plan) => plan.deleted_at instanceof Date)).toBe(true)
    const outbox = await db.sync_outbox.toArray()
    expect(outbox.filter((entry) => entry.action === 'DELETE' && entry.table_name === 'charging_plans')).toHaveLength(2)
  })

  it('queues one DELETE outbox entry per version when deleting a logical tariff', async () => {
    // Arrange: Seed a logical tariff with two versions to delete.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'target-base', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'target-next', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-08-15'), valid_to: null }),
    ])

    // Act: Delete the logical tariff identity.
    await deleteLogicalTariff({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
    })

    // Assert: Each deleted version produces its own DELETE outbox mutation.
    const outbox = await db.sync_outbox.toArray()
    expect(outbox).toHaveLength(2)
    expect(outbox.every((entry) => entry.action === 'DELETE')).toBe(true)
  })

  it('leaves unrelated tariffs and all sessions unchanged when deleting a logical tariff', async () => {
    // Arrange: Seed target versions, one unrelated tariff, and sessions tied to both.
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'target-base', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'target-next', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-08-15'), valid_to: null }),
      buildPlan({ id: 'other', provider_id: 'provider-9', name: 'Other Plan', valid_from: utc('2026-01-01'), valid_to: null }),
    ])
    await db.sessions.bulkAdd([
      buildSession({ id: 'session-1', tariff_plan_id: 'target-base' }),
      buildSession({ id: 'session-2', provider_id: 'provider-9', provider_name_snapshot: 'Other Provider', charging_plan_name_snapshot: 'Other Plan', tariff_plan_id: 'other' }),
    ])
    const sessionsBefore = await db.sessions.toArray()

    // Act: Delete the target logical tariff identity.
    await deleteLogicalTariff({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
    })

    // Assert: Unrelated tariffs stay active and every session row remains unchanged.

    const unrelatedPlan = await db.charging_plans.get('other')
    expect(unrelatedPlan?.deleted_at).toBeUndefined()

    const sessions = await db.sessions.toArray()
    expect(sessions).toEqual(sessionsBefore)
  })

  it('updates provider plan selections when moving a logical tariff to another provider', async () => {
    // Arrange: Seed a logical tariff version plus an active selection row that references it.
    await db.charging_plans.add(
      buildPlan({ id: 'target-base', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: null })
    )
    await db.provider_plan_selections.add({
      id: 'selection-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      tariff_plan_id: 'target-base',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      price_snapshot: { label: 'Lidl', kWhPrice: 49 },
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    })

    // Act: Move the logical tariff identity to another provider.
    await updateLogicalTariffDetails({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextProviderId: 'provider-2',
      nextName: 'Lidl Plus',
    })

    // Assert: Referencing provider selection rows are updated to the new provider as part of the same change.
    const selection = await db.provider_plan_selections.get('selection-1')
    expect(selection?.provider_id).toBe('provider-2')
    const outbox = await db.sync_outbox.toArray()
    expect(outbox.some((entry) => entry.table_name === 'provider_plan_selections' && entry.action === 'UPDATE')).toBe(true)
  })

  it('rejects a stale logical-tariff move after reconciliation removes its destination provider without recreating references', async () => {
    // Arrange: A stale editor has source plans and an active selection pointing at a staged destination provider.
    const stagedProvider: Provider = {
      id: 'staged-provider',
      user_id: 'user-1',
      name: 'Staged provider',
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    }
    await db.providers.add(stagedProvider)
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'stale-base', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'stale-next', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-08-15'), valid_to: null }),
    ])
    await db.provider_plan_selections.add({
      id: 'stale-selection',
      user_id: 'user-1',
      provider_id: 'provider-1',
      tariff_plan_id: 'stale-base',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      price_snapshot: { label: 'Lidl', kWhPrice: 49 },
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    })
    const snapshot = async (): Promise<string> => JSON.stringify({
      chargingPlans: await db.charging_plans.orderBy('id').toArray(),
      providerPlanSelections: await db.provider_plan_selections.orderBy('id').toArray(),
      syncOutbox: await db.sync_outbox.orderBy('id').toArray(),
    })
    const before = await snapshot()

    const reconciliationRuntime = new EVAnalyticsDB()
    await reconciliationRuntime.providers.delete(stagedProvider.id)
    reconciliationRuntime.close()

    // Act/Assert: The stale move must fail before it can mutate local rows or queue orphaning payloads.
    await expect(updateLogicalTariffDetails({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
      nextProviderId: stagedProvider.id,
      nextName: 'Lidl Plus',
    })).rejects.toBeInstanceOf(ProviderReferenceUnavailableError)

    // Assert: Every persisted row and queue entry remains byte-for-byte unchanged.
    expect(await snapshot()).toBe(before)
    const outbox = await db.sync_outbox.toArray()
    expect(outbox.some((entry) => (
      entry.table_name === 'charging_plans'
      && 'provider_id' in entry.payload
      && entry.payload.provider_id === stagedProvider.id
    ))).toBe(false)
    expect(outbox.some((entry) => (
      entry.table_name === 'provider_plan_selections'
      && 'provider_id' in entry.payload
      && entry.payload.provider_id === stagedProvider.id
    ))).toBe(false)
  })

  it('soft-deletes provider plan selections that point at a deleted logical tariff', async () => {
    // Arrange: Seed a logical tariff version plus an active selection row that references it.
    await db.charging_plans.add(
      buildPlan({ id: 'target-base', provider_id: 'provider-1', name: 'Lidl', valid_from: utc('2026-01-01'), valid_to: null })
    )
    await db.provider_plan_selections.add({
      id: 'selection-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      tariff_plan_id: 'target-base',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      price_snapshot: { label: 'Lidl', kWhPrice: 49 },
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    })

    // Act: Delete the logical tariff identity.
    await deleteLogicalTariff({
      userId: 'user-1',
      providerId: 'provider-1',
      name: 'Lidl',
    })

    // Assert: Referencing selection rows are also soft-deleted so active-selection state cannot go stale.
    const selection = await db.provider_plan_selections.get('selection-1')
    expect(selection?.deleted_at).toBeInstanceOf(Date)
    const outbox = await db.sync_outbox.toArray()
    expect(outbox.some((entry) => entry.table_name === 'provider_plan_selections' && entry.action === 'DELETE')).toBe(true)
  })

  it('rejects changing a current tariff to a positive fee that overlaps another paid tariff', async () => {
    // Arrange: Seed one editable zero-fee tariff and one overlapping paid tariff.
    const editable = buildPlan({
      id: 'editable-free-tariff',
      name: 'Free tariff',
      monthly_base_fee: 0,
    })
    await db.charging_plans.bulkAdd([
      editable,
      buildPlan({
        id: 'existing-paid-tariff',
        name: 'Paid tariff',
        monthly_base_fee: 499,
      }),
    ])
    const plansBefore = await db.charging_plans.toArray()

    // Act: Add a positive fee to the editable tariff without changing its interval.
    const update = updateCurrentTariffVersion({
      userId: editable.user_id,
      providerId: editable.provider_id,
      name: editable.name,
      currentVersionId: editable.id,
      validFrom: editable.valid_from,
      nextName: editable.name,
      prices: buildPrices({ ac_price_per_kwh: 49, monthly_base_fee: 999 }),
    })

    // Assert: The conflicting update is rejected atomically.
    await expect(update).rejects.toThrow(
      'Paid tariff validity overlaps with another active paid tariff for this provider',
    )
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a paid successor that overlaps another paid tariff for the provider', async () => {
    // Arrange: Seed one open zero-fee baseline and another paid tariff.
    const baseline = await seedOpenBaseline({
      name: 'Free tariff',
      monthly_base_fee: 0,
    })
    await db.charging_plans.add(buildPlan({
      id: 'existing-paid-tariff',
      name: 'Paid tariff',
      monthly_base_fee: 499,
    }))
    const plansBefore = await db.charging_plans.toArray()

    // Act: Schedule a paid successor within the other paid tariff's interval.
    const createSuccessor = createSuccessorTariffVersion({
      userId: baseline.user_id,
      providerId: baseline.provider_id,
      name: baseline.name,
      nextName: baseline.name,
      effectiveFrom: utc('2026-08-01'),
      prices: buildPrices({ ac_price_per_kwh: 49, monthly_base_fee: 999 }),
    })

    // Assert: Neither the baseline nor outbox changes when the successor conflicts.
    await expect(createSuccessor).rejects.toThrow(
      'Paid tariff validity overlaps with another active paid tariff for this provider',
    )
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a paid promotion that overlaps another paid tariff for the provider', async () => {
    // Arrange: Seed one open zero-fee baseline and another paid tariff.
    const baseline = await seedOpenBaseline({
      name: 'Free tariff',
      monthly_base_fee: 0,
    })
    await db.charging_plans.add(buildPlan({
      id: 'existing-paid-tariff',
      name: 'Paid tariff',
      monthly_base_fee: 499,
    }))
    const plansBefore = await db.charging_plans.toArray()

    // Act: Schedule a temporary positive monthly fee inside the other paid interval.
    const schedulePromotion = scheduleTemporaryPromotion({
      userId: baseline.user_id,
      providerId: baseline.provider_id,
      name: baseline.name,
      promoStart: utc('2026-08-01'),
      promoEndInclusive: utc('2026-08-31'),
      prices: buildPrices({ ac_price_per_kwh: 39, monthly_base_fee: 999 }),
    })

    // Assert: The promotion sequence is rejected before any local writes.
    await expect(schedulePromotion).rejects.toThrow(
      'Paid tariff validity overlaps with another active paid tariff for this provider',
    )
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects moving a paid logical tariff onto another provider paid interval', async () => {
    // Arrange: Seed paid tariffs under two providers with different names.
    const moving = buildPlan({
      id: 'moving-paid-tariff',
      provider_id: 'provider-1',
      name: 'Moving tariff',
      monthly_base_fee: 499,
    })
    await db.charging_plans.bulkAdd([
      moving,
      buildPlan({
        id: 'destination-paid-tariff',
        provider_id: 'provider-2',
        name: 'Destination tariff',
        monthly_base_fee: 999,
      }),
    ])
    const plansBefore = await db.charging_plans.toArray()

    // Act: Move the first paid tariff onto the destination provider.
    const move = updateLogicalTariffDetails({
      userId: moving.user_id,
      providerId: moving.provider_id,
      name: moving.name,
      nextProviderId: 'provider-2',
      nextName: moving.name,
    })

    // Assert: Provider-level paid overlap blocks the move atomically.
    await expect(move).rejects.toThrow(
      'Paid tariff validity overlaps with another active paid tariff for this provider',
    )
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('should save a charging plan and create an outbox entry', async () => {
    // Arrange: Build a charging plan with cents-based pricing.
    const planData: ChargingPlan = {
      id: 'plan-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Supercharger',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 45,
      dc_price_per_kwh: 45 ,
      monthly_base_fee: 0,
      session_fee: 0 ,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act: Save the charging plan through the service transaction.
    await saveChargingPlan(planData)

    // Assert: The charging plan and matching sync outbox item are persisted.
    const plan = await db.charging_plans.get('plan-1')
    expect(plan).toBeDefined()
    expect(plan?.name).toBe('Supercharger')

    const outbox = await db.sync_outbox.toArray()
    expect(outbox).toHaveLength(1)
    expect(outbox[0].table_name).toBe('charging_plans')
    expect(outbox[0]).toMatchObject({
      retry_count: 0,
      last_attempt_at: undefined,
      next_attempt_at: undefined,
      last_error: undefined
    })
  })

  it('should list all non-deleted charging plans', async () => {
    // Arrange: Seed one active charging plan and one soft-deleted charging plan.
    const p1: ChargingPlan = {
      id: 'p1', user_id: 'u1', provider_id: 'provider-1', name: 'Plan 1',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 50,
      dc_price_per_kwh: 50 ,
      monthly_base_fee: 0,
      session_fee: 0 ,
      created_at: new Date(), updated_at: new Date()
    }
    const p2: ChargingPlan = {
      id: 'p2', user_id: 'u1', provider_id: 'provider-1', name: 'Plan 2',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 60,
      dc_price_per_kwh: 60 ,
      monthly_base_fee: 0,
      session_fee: 0 ,
      created_at: new Date(), updated_at: new Date(),
      deleted_at: new Date()
    }

    await db.charging_plans.bulkAdd([p1, p2])

    // Act: Query active charging plans through the service.
    const plans = await getChargingPlans('u1')
    // Assert: Soft-deleted charging plans are excluded from active results.
    expect(plans).toHaveLength(1)
    expect(plans[0].id).toBe('p1')
  })

  it('returns only the current effective version for each logical tariff in the legacy plans view', async () => {
    // Arrange: Seed one past, current, and future version around the real current day.
    const now = new Date()
    const daysFromNow = (days: number): Date => new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
    await db.charging_plans.bulkAdd([
      buildPlan({ id: 'past', user_id: 'u1', provider_id: 'provider-1', name: 'Plan 1', valid_from: daysFromNow(-180), valid_to: daysFromNow(-30) }),
      buildPlan({ id: 'current', user_id: 'u1', provider_id: 'provider-1', name: 'Plan 1', valid_from: daysFromNow(-30), valid_to: daysFromNow(30) }),
      buildPlan({ id: 'future', user_id: 'u1', provider_id: 'provider-1', name: 'Plan 1', valid_from: daysFromNow(30), valid_to: null }),
      buildPlan({ id: 'other-current', user_id: 'u1', provider_id: 'provider-1', name: 'Plan 2', valid_from: daysFromNow(-15), valid_to: null }),
    ])

    // Act: Read the legacy-safe plans view.
    const plans = await getChargingPlans('u1')

    // Assert: Only the effective current version for each logical tariff is returned.
    expect(plans.map((plan) => plan.id)).toEqual(['current', 'other-current'])
  })

  it('should allow optional domestic prices and save roaming and fee based charging plan', async () => {
    // Arrange: Create a charging plan using nullable core prices with other meaningful fees.
    const planData: ChargingPlan = {
      id: 'plan-subscription-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Subscription Plan',
      valid_from: new Date(),
          valid_to: null,
      roaming_ac_price_per_kwh: 89,
      roaming_dc_price_per_kwh: 99 ,
      monthly_base_fee: 1199,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act: Save and read back.
    await saveChargingPlan(planData)
    const saved = await db.charging_plans.get('plan-subscription-1')

    // Assert: Optional and new pricing fields are persisted.
    expect(saved).toBeDefined()
    expect(saved?.ac_price_per_kwh).toBeUndefined()
    expect(saved?.dc_price_per_kwh).toBeUndefined()
    expect(saved?.roaming_ac_price_per_kwh).toBe(89)
    expect(saved?.roaming_dc_price_per_kwh).toBe(99)
    expect(saved?.monthly_base_fee).toBe(1199)
  })

  it('should reject negative monetary values', async () => {
    // Arrange: Build a charging plan with an invalid negative fee.
    const planData: ChargingPlan = {
      id: 'plan-negative-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Invalid Plan',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 45,
      dc_price_per_kwh: 55 ,
      monthly_base_fee: 0,
      session_fee: -1 ,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act/Assert: Validation should reject negative cents values.
    await expect(saveChargingPlan(planData)).rejects.toThrow('session_fee must be non-negative')
  })

  it('should reject non-integer money values', async () => {
    // Arrange: Build a charging plan with a decimal cents field.
    const planData: ChargingPlan = {
      id: 'plan-invalid-cents-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Invalid Cents Plan',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 45.5,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act/Assert: Validation should reject non-integer cents values.
    await expect(saveChargingPlan(planData)).rejects.toThrow('ac_price_per_kwh must be an integer number of cents')
  })

  it('should reject plan without meaningful pricing or fees', async () => {
    // Arrange: Create a plan with no price and no fee signals.
    const planData: ChargingPlan = {
      id: 'plan-empty-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Empty Plan',
      valid_from: new Date(),
          valid_to: null,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act/Assert: Validation should reject meaningless plan payloads.
    await expect(saveChargingPlan(planData)).rejects.toThrow('charging plan requires at least one price or fee value')
  })

  it('should allow plan payload without non-core fee fields', async () => {
    // Arrange: Core pricing only payload.
    const planData: ChargingPlan = {
      id: 'plan-other-fee-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Other Fee Plan',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 12 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act/Assert: Save succeeds with core fields only.
    await expect(saveChargingPlan(planData)).resolves.toBeUndefined()
  })

  it('should allow first unnamed tariff for a provider', async () => {
    // Arrange: Build an unnamed tariff for a provider with no existing unnamed tariff.
    const planData: ChargingPlan = {
      id: 'plan-unnamed-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: '   ',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 45 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act: Save the first unnamed tariff.
    await saveChargingPlan(planData)

    // Assert: Save succeeds and normalized name is persisted as empty string.
    const saved = await db.charging_plans.get('plan-unnamed-1')
    expect(saved?.name).toBe('')
  })

  it('should reject overlapping unnamed tariff versions for the same provider', async () => {
    // Arrange: Seed an existing unnamed active tariff for the same provider.
    const firstUnnamed: ChargingPlan = {
      id: 'plan-unnamed-existing',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: '',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 40 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }
    await saveChargingPlan(firstUnnamed)

    const secondUnnamed: ChargingPlan = {
      id: 'plan-unnamed-new',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: '   ',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 50 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act/Assert: Overlapping unnamed versions are rejected.
    await expect(saveChargingPlan(secondUnnamed)).rejects.toThrow('Tariff validity overlaps with an existing active version for this provider and name')
  })

  it('should allow named and unnamed tariffs for the same provider', async () => {
    // Arrange: Seed one unnamed tariff for the provider.
    const unnamed: ChargingPlan = {
      id: 'plan-mixed-unnamed',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: '',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 40 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }
    await saveChargingPlan(unnamed)

    const named: ChargingPlan = {
      id: 'plan-mixed-named',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Fast DC',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 55 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act: Save a named tariff for the same provider.
    await saveChargingPlan(named)

    // Assert: Named + unnamed combination is allowed.
    const savedNamed = await db.charging_plans.get('plan-mixed-named')
    expect(savedNamed?.name).toBe('Fast DC')
  })

  it('should allow unnamed tariffs for different providers', async () => {
    // Arrange: Save an unnamed tariff for provider-1.
    const providerOneUnnamed: ChargingPlan = {
      id: 'plan-provider-one-unnamed',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: '',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 40 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }
    await saveChargingPlan(providerOneUnnamed)

    const providerTwoUnnamed: ChargingPlan = {
      id: 'plan-provider-two-unnamed',
      user_id: 'user-1',
      provider_id: 'provider-2',
      name: '  ',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 60 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act: Save unnamed tariff for a different provider.
    await saveChargingPlan(providerTwoUnnamed)

    // Assert: Unnamed tariffs are allowed across different providers.
    const saved = await db.charging_plans.get('plan-provider-two-unnamed')
    expect(saved?.name).toBe('')
  })

  it('should reject overlapping named tariff versions case-insensitively for same user and provider', async () => {
    // Arrange: Seed an active named tariff.
    const existingNamed: ChargingPlan = {
      id: 'plan-named-existing',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Mobility+ M',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 45 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }
    await saveChargingPlan(existingNamed)

    const duplicateNamed: ChargingPlan = {
      id: 'plan-named-duplicate',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: '  mobility+ m ',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 49 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    }

    // Act/Assert: Case-insensitive overlap is blocked.
    await expect(saveChargingPlan(duplicateNamed)).rejects.toThrow('Tariff validity overlaps with an existing active version for this provider and name')
  })

  it('should allow same named tariff for different providers', async () => {
    // Arrange: Seed named tariff for provider-1.
    await saveChargingPlan({
      id: 'plan-provider-a',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Eco Plan',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 45 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    })

    // Act: Save same effective name for different provider.
    await saveChargingPlan({
      id: 'plan-provider-b',
      user_id: 'user-1',
      provider_id: 'provider-2',
      name: '  eco plan ',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 55 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    })

    // Assert: Different providers can reuse the same name.
    const saved = await db.charging_plans.get('plan-provider-b')
    expect(saved?.name).toBe('eco plan')
  })

  it('should allow non-overlapping versions for the same provider and name', async () => {
    // Arrange: Save first bounded version.
    await saveChargingPlan({
      id: 'plan-version-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Flex',
      valid_from: new Date('2026-01-01T00:00:00.000Z'),
      valid_to: new Date('2026-02-01T00:00:00.000Z'),
      ac_price_per_kwh: 45,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    })

    // Act: Save successor version starting exactly at previous end.
    await saveChargingPlan({
      id: 'plan-version-2',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: ' flex ',
      valid_from: new Date('2026-02-01T00:00:00.000Z'),
      valid_to: null,
      ac_price_per_kwh: 49,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    })

    // Assert: Boundary-touching versions are allowed.
    const saved = await db.charging_plans.get('plan-version-2')
    expect(saved?.name).toBe('flex')
  })

  it('allows overlapping zero-base-fee tariffs with different names under the same provider', async () => {
    // Arrange: Save the first zero-base-fee tariff.
    await saveChargingPlan({
      id: 'plan-overlap-a',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Mobility+',
      valid_from: new Date('2026-01-01T00:00:00.000Z'),
      valid_to: null,
      ac_price_per_kwh: 45,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    })

    // Act: Save an overlapping zero-base-fee tariff with a different name.
    await saveChargingPlan({
      id: 'plan-overlap-b',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Viellader',
      valid_from: new Date('2026-01-15T00:00:00.000Z'),
      valid_to: null,
      ac_price_per_kwh: 55,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    })

    // Assert: Reusable tariff definitions without a paid subscription may overlap.
    const saved = await db.charging_plans.get('plan-overlap-b')
    expect(saved?.name).toBe('Viellader')
  })

  it('rejects overlapping positive-base-fee tariffs with different names under the same provider', async () => {
    // Arrange: Save one paid tariff for the provider.
    await saveChargingPlan(buildPlan({
      id: 'paid-plan-existing',
      name: 'Mobility+',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      monthly_base_fee: 499,
    }))
    const overlappingPaidTariff = buildPlan({
      id: 'paid-plan-overlap',
      name: 'Viellader',
      valid_from: utc('2026-01-15'),
      valid_to: null,
      monthly_base_fee: 999,
    })

    // Act: Attempt to save a second paid tariff during the same provider interval.
    const save = saveChargingPlan(overlappingPaidTariff)

    // Assert: Provider-level paid subscription overlap is rejected before persistence.
    await expect(save).rejects.toThrow(
      'Paid tariff validity overlaps with another active paid tariff for this provider',
    )
    expect(await db.charging_plans.get(overlappingPaidTariff.id)).toBeUndefined()
  })

  it('allows adjacent positive-base-fee tariffs at a half-open switch boundary', async () => {
    // Arrange: Save a paid tariff that ends exactly when its replacement starts.
    await saveChargingPlan(buildPlan({
      id: 'paid-plan-ending',
      name: 'Old paid tariff',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-01'),
      monthly_base_fee: 499,
    }))
    const replacement = buildPlan({
      id: 'paid-plan-starting',
      name: 'New paid tariff',
      valid_from: utc('2026-08-01'),
      valid_to: null,
      monthly_base_fee: 999,
    })

    // Act: Save the replacement on the exclusive end boundary.
    await saveChargingPlan(replacement)

    // Assert: Both adjacent paid intervals remain available.
    expect(await db.charging_plans.get(replacement.id)).toBeDefined()
  })

  it('ignores soft-deleted paid tariffs when checking provider overlap', async () => {
    // Arrange: Seed historical paid data that has already been soft-deleted.
    await db.charging_plans.add(buildPlan({
      id: 'deleted-paid-plan',
      name: 'Deleted paid tariff',
      monthly_base_fee: 499,
      deleted_at: utc('2026-07-01'),
    }))
    const replacement = buildPlan({
      id: 'active-paid-plan',
      name: 'Active paid tariff',
      monthly_base_fee: 999,
    })

    // Act: Save an otherwise overlapping active paid tariff.
    await saveChargingPlan(replacement)

    // Assert: Deleted history does not reserve the provider interval.
    expect(await db.charging_plans.get(replacement.id)).toBeDefined()
  })

  it('allows an existing paid tariff row to update without conflicting with itself', async () => {
    // Arrange: Save one paid tariff.
    const existing = buildPlan({
      id: 'paid-plan-update',
      name: 'Paid tariff',
      monthly_base_fee: 499,
    })
    await saveChargingPlan(existing)
    await db.sync_outbox.clear()

    // Act: Update non-identity pricing on the same row and interval.
    await saveChargingPlan({
      ...existing,
      ac_price_per_kwh: 55,
      monthly_base_fee: 599,
    })

    // Assert: Self-exclusion permits the update and queues one mutation.
    expect((await db.charging_plans.get(existing.id))?.monthly_base_fee).toBe(599)
    expect(await db.sync_outbox.count()).toBe(1)
  })

  it('should allow reusing named tariff when conflicting record is soft-deleted', async () => {
    // Arrange: Seed a soft-deleted named tariff.
    await db.charging_plans.add({
      id: 'plan-deleted',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: 'Night Saver',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 35 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date(),
      deleted_at: new Date()
    })

    // Act: Save an active replacement with same effective name.
    await saveChargingPlan({
      id: 'plan-active-replacement',
      user_id: 'user-1',
      provider_id: 'provider-1',
      name: '  night saver ',
      valid_from: new Date(),
          valid_to: null,
      ac_price_per_kwh: 39 ,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: new Date(),
      updated_at: new Date()
    })

    // Assert: Soft-deleted rows are ignored by uniqueness checks.
    const saved = await db.charging_plans.get('plan-active-replacement')
    expect(saved?.name).toBe('night saver')
  })

  it('retires the current version through its inclusive final active date without future versions', async () => {
    // Arrange: Seed the one version effective on the confirmed UTC retirement date.
    const current = buildPlan({
      id: 'retire-current',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      updated_at: utc('2026-08-01'),
    })
    await db.charging_plans.add(current)

    // Act: Retire the tariff on its final inclusive active day.
    await withSystemTime('2026-08-16T12:00:00.000Z', () => retireLogicalTariff(buildRetirementInput([current])))

    // Assert: The stored half-open boundary is the following UTC day and one update is queued.
    const retired = await db.charging_plans.get(current.id)
    expect(retired?.valid_to).toEqual(utc('2026-08-17'))
    expect(retired?.deleted_at).toBeUndefined()
    const outbox = await db.sync_outbox.toArray()
    expect(outbox).toHaveLength(1)
    expect(outbox.map((entry) => [entry.table_name, entry.action, (entry.payload as ChargingPlan).id])).toEqual([
      ['charging_plans', 'UPDATE', current.id],
    ])
  })

  it('normalizes a non-midnight retirement date to the next UTC midnight boundary', async () => {
    // Arrange: Seed a version whose existing exclusive boundary is the next UTC day.
    const current = buildPlan({
      id: 'utc-normalized-current',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-17'),
    })
    await db.charging_plans.add(current)

    // Act: Retire using a non-midnight instant on the inclusive UTC calendar day.
    await withSystemTime('2026-08-16T12:00:00.000Z', () => retireLogicalTariff(buildRetirementInput([current], {
      retirementDate: new Date('2026-08-16T18:30:00.000Z'),
    })))

    // Assert: Storage retains the date-only half-open boundary instead of preserving the input time.
    expect((await db.charging_plans.get(current.id))?.valid_to).toEqual(utc('2026-08-17'))
  })

  it('rejects a retirement confirmation that becomes stale after its scheduled successor starts without writes', async () => {
    // Arrange: Confirm retirement before a scheduled successor becomes effective, then advance the UTC clock past that boundary.
    const current = buildPlan({
      id: 'stale-retirement-current',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-17'),
      updated_at: utc('2026-08-01'),
    })
    const successor = buildPlan({
      id: 'stale-retirement-successor',
      valid_from: utc('2026-08-17'),
      valid_to: null,
      updated_at: utc('2026-08-02'),
    })
    await db.charging_plans.bulkAdd([current, successor])
    const input = buildRetirementInput([current, successor])
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: An action confirmed for yesterday must not cancel a successor that is already active today.
    await withSystemTime('2026-08-17T12:00:00.000Z', async () => {
      await expect(retireLogicalTariff(input)).rejects.toThrow('Tariff retirement confirmation is stale')
    })
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('retires the current version, cancels future versions, and preserves unrelated history', async () => {
    // Arrange: Seed a current target, two future versions, and unrelated selection and session history.
    const current = buildPlan({
      id: 'retire-current',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-09-01'),
      updated_at: utc('2026-08-01'),
    })
    const future = buildPlan({
      id: 'retire-future',
      valid_from: utc('2026-09-01'),
      valid_to: utc('2026-10-01'),
      updated_at: utc('2026-08-02'),
    })
    const laterFuture = buildPlan({
      id: 'retire-later-future',
      valid_from: utc('2026-10-01'),
      valid_to: null,
      updated_at: utc('2026-08-03'),
    })
    const unrelated = buildPlan({ id: 'unrelated', provider_id: 'provider-9', name: 'Other tariff' })
    await db.charging_plans.bulkAdd([current, future, laterFuture, unrelated])
    await db.provider_plan_selections.add({
      id: 'selection-1',
      user_id: 'user-1',
      provider_id: 'provider-1',
      tariff_plan_id: current.id,
      valid_from: utc('2026-01-01'),
      valid_to: null,
      price_snapshot: { label: 'Lidl', kWhPrice: 49 },
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    })
    await db.sessions.add(buildSession({
      id: 'session-1',
      tariff_plan_id: current.id,
      charging_plan_name_snapshot: 'Lidl at historical price',
    }))
    const selectionBefore = await db.provider_plan_selections.get('selection-1')
    const sessionsBefore = await db.sessions.toArray()
    const unrelatedBefore = await db.charging_plans.get(unrelated.id)

    // Act: Retire the target timeline while later versions are still scheduled.
    await withSystemTime('2026-08-16T12:00:00.000Z', () => retireLogicalTariff(buildRetirementInput([current, future, laterFuture])))

    // Assert: Only charging-plan rows and their outbox records change; selection, session snapshot, and unrelated tariff remain intact.
    expect((await db.charging_plans.get(current.id))?.valid_to).toEqual(utc('2026-08-17'))
    expect((await db.charging_plans.get(future.id))?.deleted_at).toBeInstanceOf(Date)
    expect((await db.charging_plans.get(laterFuture.id))?.deleted_at).toBeInstanceOf(Date)
    expect(await db.provider_plan_selections.get('selection-1')).toEqual(selectionBefore)
    expect(await db.sessions.toArray()).toEqual(sessionsBefore)
    expect(await db.charging_plans.get(unrelated.id)).toEqual(unrelatedBefore)

    const outbox = await db.sync_outbox.toArray()
    expect(outbox.map((entry) => [entry.table_name, entry.action, (entry.payload as ChargingPlan).id])).toEqual([
      ['charging_plans', 'UPDATE', current.id],
      ['charging_plans', 'DELETE', future.id],
      ['charging_plans', 'DELETE', laterFuture.id],
    ])
  })

  it('rejects stale, missing, added, and interval-changed retirement snapshots without writes', async () => {
    // Arrange: Prepare one valid confirmation snapshot per concurrent-change scenario.
    const scenarios = [
      {
        name: 'updated timestamp',
        mutate: async (current: ChargingPlan) => {
          await db.charging_plans.put({ ...current, updated_at: utc('2026-08-16') })
        },
      },
      {
        name: 'missing version',
        mutate: async (current: ChargingPlan) => {
          await db.charging_plans.put({ ...current, deleted_at: utc('2026-08-16') })
        },
      },
      {
        name: 'added version',
        mutate: async () => {
          await db.charging_plans.add(buildPlan({ id: 'concurrently-added', valid_from: utc('2026-09-01') }))
        },
      },
      {
        name: 'changed interval',
        mutate: async (current: ChargingPlan) => {
          await db.charging_plans.put({ ...current, valid_to: utc('2026-12-01') })
        },
      },
    ]

    for (const { name, mutate } of scenarios) {
      await db.charging_plans.clear()
      await db.sync_outbox.clear()
      const current = buildPlan({
        id: `snapshot-${name}`,
        valid_from: utc('2026-01-01'),
        valid_to: null,
        updated_at: utc('2026-08-01'),
      })
      await db.charging_plans.add(current)
      const input = buildRetirementInput([current])
      await mutate(current)
      const plansBefore = await db.charging_plans.toArray()

      // Act/Assert: The complete confirmation snapshot must still match before retirement writes begin.
      await expect(retireLogicalTariff(input), name).rejects.toThrow('Tariff retirement confirmation is stale')
      expect(await db.charging_plans.toArray()).toEqual(plansBefore)
      expect(await db.sync_outbox.count()).toBe(0)
    }
  })

  it('rejects cross-user, missing-applicable, and non-extending retirement requests without writes', async () => {
    // Arrange: Seed an owned finite timeline, a different user timeline, and preserve their state.
    const expired = buildPlan({ id: 'expired', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-16') })
    const otherUser = buildPlan({
      id: 'other-user',
      user_id: 'user-2',
      provider_id: 'provider-2',
      name: 'Other user tariff',
      valid_from: utc('2026-01-01'),
    })
    await db.charging_plans.bulkAdd([expired, otherUser])
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: Ownership, date applicability, and a boundary that would extend expired history are rejected before writes.
    await withSystemTime('2026-08-16T12:00:00.000Z', async () => {
      await expect(retireLogicalTariff(buildRetirementInput([], {
        userId: 'user-1',
        providerId: otherUser.provider_id,
        name: otherUser.name,
      }))).rejects.toThrow(
        'No applicable tariff version exists for retirement date',
      )
      await expect(retireLogicalTariff(buildRetirementInput([expired], { retirementDate: utc('2026-08-16') }))).rejects.toThrow(
        'Retirement must not extend an expired tariff version',
      )
      await expect(retireLogicalTariff(buildRetirementInput([expired], { retirementDate: utc('2026-09-01') }))).rejects.toThrow(
        'Tariff retirement confirmation is stale',
      )
    })
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a retirement that leaves an invalid paid tariff timeline without writes', async () => {
    // Arrange: Seed a pre-existing paid overlap that retirement must not silently preserve.
    const current = buildPlan({
      id: 'retiring-paid',
      monthly_base_fee: 499,
      valid_from: utc('2026-01-01'),
      valid_to: null,
    })
    await db.charging_plans.bulkAdd([
      current,
      buildPlan({
        id: 'conflicting-paid',
        name: 'Other paid tariff',
        monthly_base_fee: 999,
        valid_from: utc('2026-02-01'),
        valid_to: null,
      }),
    ])
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: Existing provider-level paid invariants are enforced before retirement changes any row.
    await withSystemTime('2026-08-16T12:00:00.000Z', async () => {
      await expect(retireLogicalTariff(buildRetirementInput([current]))).rejects.toThrow(
        'Paid tariff validity overlaps with another active paid tariff for this provider',
      )
    })
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rejects a retirement that leaves an overlapping same-identity free version active', async () => {
    // Arrange: Seed an invalid overlapping free timeline that provider-level paid checks do not cover.
    const current = buildPlan({
      id: 'retiring-free',
      valid_from: utc('2026-01-01'),
      valid_to: null,
      monthly_base_fee: 0,
    })
    const overlapping = buildPlan({
      id: 'overlapping-free',
      name: ' Lidl ',
      valid_from: utc('2026-08-01'),
      valid_to: null,
      monthly_base_fee: 0,
    })
    await db.charging_plans.bulkAdd([current, overlapping])
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: Retirement must not leave any non-deleted same logical timeline overlap behind.
    await withSystemTime('2026-08-16T12:00:00.000Z', async () => {
      await expect(retireLogicalTariff(buildRetirementInput([current, overlapping]))).rejects.toThrow(
        'Tariff validity overlaps with an existing active version for this provider and name',
      )
    })
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('rolls back every retirement write when a charging-plan row write fails', async () => {
    // Arrange: Seed a current plus future version and fail the second charging-plan write after one mutation succeeds.
    const current = buildPlan({ id: 'rollback-current', valid_to: utc('2026-09-01') })
    const future = buildPlan({ id: 'rollback-future', valid_from: utc('2026-09-01'), valid_to: null })
    await db.charging_plans.bulkAdd([current, future])
    const plansBefore = await db.charging_plans.toArray()
    const originalPut = db.charging_plans.put.bind(db.charging_plans)
    const putSpy = vi.spyOn(db.charging_plans, 'put')
      .mockImplementationOnce((plan, key) => originalPut(plan, key))
      .mockRejectedValueOnce(new Error('charging-plan write failure'))

    try {
      // Act/Assert: A row failure rolls back both plan and outbox mutations.
      await withSystemTime('2026-08-16T12:00:00.000Z', async () => {
        await expect(retireLogicalTariff(buildRetirementInput([current, future]))).rejects.toThrow('charging-plan write failure')
      })
      expect(await db.charging_plans.toArray()).toEqual(plansBefore)
      expect(await db.sync_outbox.count()).toBe(0)
    } finally {
      putSpy.mockRestore()
    }
  })

  it('rolls back every retirement write when an outbox write fails', async () => {
    // Arrange: Seed a current plus future version and fail the first outbox mutation in the transaction.
    const current = buildPlan({ id: 'rollback-current', valid_to: utc('2026-09-01') })
    const future = buildPlan({ id: 'rollback-future', valid_from: utc('2026-09-01'), valid_to: null })
    await db.charging_plans.bulkAdd([current, future])
    const plansBefore = await db.charging_plans.toArray()
    const addSpy = vi.spyOn(db.sync_outbox, 'add').mockRejectedValueOnce(new Error('outbox failure'))

    try {
      // Act/Assert: A queue failure rolls back the current closure and future cancellation together.
      await withSystemTime('2026-08-16T12:00:00.000Z', async () => {
        await expect(retireLogicalTariff(buildRetirementInput([current, future]))).rejects.toThrow('outbox failure')
      })
      expect(await db.charging_plans.toArray()).toEqual(plansBefore)
      expect(await db.sync_outbox.count()).toBe(0)
    } finally {
      addSpy.mockRestore()
    }
  })

  it('rejects retired timelines from normal mutation workflows while allowing an ordinary disjoint create', async () => {
    // Arrange: Seed a fully retired tariff and preserve it before trying normal mutation paths.
    const retired = buildPlan({
      id: 'retired',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-07-01'),
      monthly_base_fee: 0,
    })
    await db.charging_plans.add(retired)
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: Retired history is immutable through all normal version and detail flows.
    await expect(updateCurrentTariffVersion({
      userId: retired.user_id,
      providerId: retired.provider_id,
      name: retired.name,
      currentVersionId: retired.id,
      validFrom: retired.valid_from,
      nextName: retired.name,
      prices: buildPrices({ ac_price_per_kwh: 55 }),
    })).rejects.toThrow('Cannot modify a retired logical tariff')
    await expect(scheduleTemporaryPromotion({
      userId: retired.user_id,
      providerId: retired.provider_id,
      name: retired.name,
      promoStart: utc('2026-09-01'),
      promoEndInclusive: utc('2026-09-02'),
      prices: buildPrices({ ac_price_per_kwh: 39 }),
    })).rejects.toThrow('Cannot modify a retired logical tariff')
    await expect(createSuccessorTariffVersion({
      userId: retired.user_id,
      providerId: retired.provider_id,
      name: retired.name,
      nextName: retired.name,
      effectiveFrom: utc('2026-09-01'),
      prices: buildPrices({ ac_price_per_kwh: 35 }),
    })).rejects.toThrow('Cannot modify a retired logical tariff')
    await expect(updateLogicalTariffDetails({
      userId: retired.user_id,
      providerId: retired.provider_id,
      name: retired.name,
      nextProviderId: retired.provider_id,
      nextName: 'Lidl renamed',
    })).rejects.toThrow('Cannot modify a retired logical tariff')
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)

    // Act: Create a new disjoint version through the ordinary save path.
    const replacement = buildPlan({
      id: 'replacement',
      valid_from: utc('2026-09-01'),
      valid_to: null,
      monthly_base_fee: 0,
    })
    await saveChargingPlan(replacement)

    // Assert: Ordinary creation preserves retired history and the inactive gap.
    expect(await db.charging_plans.get(retired.id)).toEqual(retired)
    expect(await db.charging_plans.get(replacement.id)).toBeDefined()
  })

  it('rejects an ordinary save that edits a fully retired row', async () => {
    // Arrange: Seed a fully retired row and retain its original snapshot.
    const retired = buildPlan({
      id: 'retired-save',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-07-01'),
      ac_price_per_kwh: 49,
    })
    await db.charging_plans.add(retired)
    const plansBefore = await db.charging_plans.toArray()

    // Act/Assert: Updating a retired row through the ordinary save path is rejected without persistence.
    await expect(saveChargingPlan({
      ...retired,
      ac_price_per_kwh: 55,
      valid_to: utc('2026-08-01'),
    })).rejects.toThrow('Cannot modify a retired logical tariff')
    expect(await db.charging_plans.toArray()).toEqual(plansBefore)
    expect(await db.sync_outbox.count()).toBe(0)
  })
})
