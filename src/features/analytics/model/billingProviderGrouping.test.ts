import { describe, expect, it } from 'vitest'
import { createAnalyticsPeriod } from './analyticsPeriods'
import { calculateBillingProviderBreakdown } from './billingProviderBreakdown'
import { getObservedProviderRateCtPerKwh, getProviderPriceInclBaseFeeCtPerKwh, type BillingProviderGroup } from './billingProviderBreakdown'
import { groupBillingProviders } from './billingProviderGrouping'

/** Test suite for responsive provider grouping and stable segment colors. */
describe('groupBillingProviders', () => {
  const period = createAnalyticsPeriod({ kind: 'preset', preset: '7-days' }, new Date('2026-07-15T12:00:00Z'))

  function breakdownFor(
    names: string[],
    selectedPeriod = period,
    dates: string | readonly string[] = '2026-07-14',
    sessionMode: 'ad_hoc' | 'plan' = 'ad_hoc',
  ) {
    const sessions = names.map((name, index) => {
      const date = typeof dates === 'string' ? dates : dates[index] ?? dates[0]
      const shared = {
        id: `session-${index}`, user_id: 'owner', session_timestamp: new Date(`${date}T${String(index % 24).padStart(2, '0')}:00:00Z`),
        provider_name_snapshot: name, charging_type: 'AC' as const, kwh_billed: names.length - index,
        total_cost: 100, applied_session_fee: 0, created_at: new Date('2026-07-14T12:00:00Z'),
        updated_at: new Date('2026-07-14T12:00:00Z'),
      }
      return sessionMode === 'plan'
        ? { ...shared, session_mode: 'plan' as const, provider_id: 'provider-1', tariff_plan_id: 'plan-1', pricing_context: 'standard' as const }
        : {
          ...shared, session_mode: 'ad_hoc' as const, provider_id: null, tariff_plan_id: null, plan_selection_id: null,
          pricing_context: 'ad_hoc' as const, ad_hoc_pricing: { pricePerKwh: 1 },
        }
    })
    return calculateBillingProviderBreakdown(sessions, selectedPeriod)
  }

  it('uses mobile and desktop limits and keeps the same groups for rows and bar', () => {
    // Arrange
    const breakdown = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'])

    // Act
    const mobile = groupBillingProviders(breakdown.groups, 'bottom-dock')
    const desktop = groupBillingProviders(breakdown.groups, 'sidebar')

    // Assert
    expect(mobile.groups.map(({ name }) => name)).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta', 'Others'])
    expect(desktop.groups.map(({ name }) => name)).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Others'])
    expect(mobile.groups.at(-1)).toMatchObject({ name: 'Others', sessionCount: 2, billedEnergyKwh: 3, totalCostCents: 200 })
    expect(mobile.groups.at(-1)?.members?.map(({ name }) => name)).toEqual(['Epsilon', 'Zeta'])
    expect(mobile.barGroups).toEqual(mobile.groups)
  })

  it.each([
    ['bottom-dock', 0, 0, 0],
    ['bottom-dock', 1, 1, 0],
    ['bottom-dock', 3, 3, 0],
    ['bottom-dock', 4, 4, 0],
    ['bottom-dock', 5, 4, 1],
    ['bottom-dock', 6, 4, 2],
    ['bottom-dock', 10, 4, 6],
    ['sidebar', 5, 5, 0],
    ['sidebar', 6, 5, 1],
  ] as const)('applies the %s threshold with %i providers', (layout, count, named, hidden) => {
    // Arrange
    const breakdown = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta', 'Iota', 'Kappa'].slice(0, count))

    // Act
    const grouped = groupBillingProviders(breakdown.groups, layout)

    // Assert
    expect(grouped.groups.filter((group) => !group.isOthers)).toHaveLength(named)
    expect(grouped.hiddenProviderCount).toBe(hidden)
    expect(grouped.groups.filter((group) => group.isOthers)).toHaveLength(hidden > 0 ? 1 : 0)
    expect(grouped.groups.filter((group) => !group.isOthers).map(({ name }) => name)).toEqual(
      breakdown.groups.slice(0, named).map(({ name }) => name),
    )
    expect(grouped.groups.at(-1)?.members?.map(({ name }) => name) ?? []).toEqual(
      breakdown.groups.slice(named).map(({ name }) => name),
    )
  })

  it('preserves hidden group totals when cost or energy measurements are unavailable', () => {
    // Arrange
    const makeGroup = (group: Partial<BillingProviderGroup> & Pick<BillingProviderGroup, 'name' | 'normalizedName'>): BillingProviderGroup => ({
      sessionCount: 1,
      validBilledEnergySessionCount: 0,
      billedEnergyKwh: null,
      totalCostCents: 100,
      ...group,
    })
    const groups = [
      makeGroup({ name: 'A', normalizedName: 'a', billedEnergyKwh: 5, validBilledEnergySessionCount: 1 }),
      makeGroup({ name: 'B', normalizedName: 'b', billedEnergyKwh: 4, validBilledEnergySessionCount: 1 }),
      makeGroup({ name: 'C', normalizedName: 'c', billedEnergyKwh: 3, validBilledEnergySessionCount: 1 }),
      makeGroup({ name: 'D', normalizedName: 'd', billedEnergyKwh: 2, validBilledEnergySessionCount: 1 }),
      makeGroup({ name: 'E', normalizedName: 'e', billedEnergyKwh: null, totalCostCents: null }),
      makeGroup({ name: 'F', normalizedName: 'f', billedEnergyKwh: null, totalCostCents: 250 }),
    ]

    // Act
    const grouped = groupBillingProviders(groups, 'bottom-dock')

    // Assert
    expect(grouped.groups.at(-1)).toMatchObject({
      name: 'Others', sessionCount: 2, validBilledEnergySessionCount: 0, billedEnergyKwh: null, totalCostCents: null,
    })
    expect(grouped.groups.at(-1)?.members?.map(({ name }) => name)).toEqual(['E', 'F'])
  })

  it('keeps a provider color stable when rank changes and resolves collisions deterministically', () => {
    // Arrange
    const first = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
    const reordered = breakdownFor(['Beta', 'Gamma', 'Delta', 'Epsilon', 'Alpha'])

    // Act
    const firstColors = Object.fromEntries(groupBillingProviders(first.groups, 'sidebar').groups.map((group) => [group.normalizedName, group.color]))
    const reorderedColors = Object.fromEntries(groupBillingProviders(reordered.groups, 'sidebar').groups.map((group) => [group.normalizedName, group.color]))

    // Assert
    expect(reorderedColors.alpha).toBe(firstColors.alpha)
    expect(firstColors.alpha).toBe('#8F694A')
    expect(firstColors.beta).toBe('#E69F00')
  })

  it('keeps color stable when a provider crosses the mobile visibility cutoff', () => {
    // Arrange
    const original = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
    const reordered = breakdownFor(['Delta', 'Alpha', 'Beta', 'Gamma', 'Epsilon'])

    // Act
    const originalColor = groupBillingProviders(original.groups, 'bottom-dock').providerColors.get('gamma')
    const reorderedColor = groupBillingProviders(reordered.groups, 'bottom-dock').providerColors.get('gamma')

    // Assert
    expect(originalColor).toBe(reorderedColor)
    expect(groupBillingProviders(original.groups, 'bottom-dock').groups.at(-1)?.isOthers).toBe(true)
  })

  it('keeps colliding identities stable when either crosses the mobile cutoff', () => {
    // Arrange
    const original = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Zeta', 'Delta'])
    const reordered = breakdownFor(['Alpha', 'Zeta', 'Gamma', 'Beta', 'Delta'])

    // Act
    const originalColors = groupBillingProviders(original.groups, 'bottom-dock').providerColors
    const reorderedColors = groupBillingProviders(reordered.groups, 'bottom-dock').providerColors

    // Assert
    expect(originalColors.get('beta')).toBe(reorderedColors.get('beta'))
    expect(originalColors.get('zeta')).toBe(reorderedColors.get('zeta'))
  })

  it('keeps existing colors when a noncolliding provider is added', () => {
    // Arrange
    const initial = breakdownFor(['Alpha', 'Beta', 'Gamma'])
    const extended = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Omega'])

    // Act
    const initialColors = groupBillingProviders(initial.groups, 'sidebar').providerColors
    const extendedColors = groupBillingProviders(extended.groups, 'sidebar').providerColors

    // Assert
    expect(extendedColors.get('alpha')).toBe(initialColors.get('alpha'))
    expect(extendedColors.get('beta')).toBe(initialColors.get('beta'))
    expect(extendedColors.get('gamma')).toBe(initialColors.get('gamma'))
  })

  it('sorts named and hidden providers within energy-based membership and keeps Others last', () => {
    // Arrange: Energy establishes the first four named providers and hidden membership.
    const breakdown = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'])
    const spends = new Map([['alpha', 100], ['beta', 500], ['gamma', 300], ['delta', 400], ['epsilon', 200], ['zeta', 600]])
    const groups = breakdown.groups.map((group) => ({ ...group, totalCostCents: spends.get(group.normalizedName)! }))
    const energyMembership = groupBillingProviders(groups, 'bottom-dock')

    // Act: Spending sort reorders visible and hidden members independently.
    const spendingSorted = groupBillingProviders(groups, 'bottom-dock', 'spending')

    // Assert
    expect(spendingSorted.groups.map(({ name }) => name)).toEqual(['Beta', 'Delta', 'Gamma', 'Alpha', 'Others'])
    expect(spendingSorted.groups.at(-1)?.members?.map(({ name }) => name)).toEqual(['Zeta', 'Epsilon'])
    expect(energyMembership.groups.at(-1)?.members?.map(({ name }) => name)).toEqual(['Epsilon', 'Zeta'])
    expect(spendingSorted.groups.at(-1)?.isOthers).toBe(true)
    expect(spendingSorted.barGroups).toEqual(spendingSorted.groups)
  })

  it('sorts observed rates ascending with unavailable values last and normalized-name ties', () => {
    // Arrange: Equal rates and incomplete measurements span visible and hidden groups.
    const breakdown = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta'])
    const groups = breakdown.groups.map((group) => {
      const rate = new Map([['alpha', 10], ['beta', 40], ['gamma', 20], ['delta', 30], ['epsilon', 5], ['zeta', 5]]).get(group.normalizedName)
      return {
        ...group,
        totalCostCents: rate === undefined ? null : rate * (group.billedEnergyKwh ?? 0),
      }
    })

    // Act
    const sorted = groupBillingProviders(groups, 'bottom-dock', 'price')

    // Assert
    expect(sorted.groups.map(({ name }) => name)).toEqual(['Alpha', 'Gamma', 'Delta', 'Beta', 'Others'])
    expect(sorted.groups.at(-1)?.members?.map(({ name }) => name)).toEqual(['Epsilon', 'Zeta', 'Eta'])
    expect(getObservedProviderRateCtPerKwh(sorted.groups.at(-1)!)).toBeNull()
  })

  it('keeps desktop membership energy-based and pools complete Others rates from totals', () => {
    // Arrange: Hidden Free and Incomplete providers have deliberately unequal rates and energy.
    const groups: BillingProviderGroup[] = [
      { normalizedName: 'alpha', name: 'Alpha', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 100, totalCostCents: 6000 },
      { normalizedName: 'beta', name: 'Beta', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 90, totalCostCents: 4500 },
      { normalizedName: 'gamma', name: 'Gamma', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 80, totalCostCents: 4000 },
      { normalizedName: 'delta', name: 'Delta', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 70, totalCostCents: 3430 },
      { normalizedName: 'epsilon', name: 'Epsilon', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 60, totalCostCents: 3600 },
      { normalizedName: 'free', name: 'Free', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 5, totalCostCents: 0 },
      { normalizedName: 'incomplete', name: 'Incomplete', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 3, totalCostCents: 240 },
    ]
    const partialGroups = groups.map((group) => group.normalizedName === 'incomplete'
      ? { ...group, sessionCount: 2, validBilledEnergySessionCount: 1 }
      : group)

    // Act: Apply every sort without changing the energy-ranked desktop cutoff.
    const energy = groupBillingProviders(groups, 'sidebar', 'energy')
    const spending = groupBillingProviders(groups, 'sidebar', 'spending')
    const price = groupBillingProviders(groups, 'sidebar', 'price')
    const partial = groupBillingProviders(partialGroups, 'sidebar', 'price')

    // Assert: Named membership stays the energy leaders; ties and Others placement are deterministic.
    const namedNames = (result: typeof energy) => result.groups.filter(({ isOthers }) => !isOthers).map(({ name }) => name)
    expect(namedNames(energy)).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
    expect(namedNames(spending)).toEqual(['Alpha', 'Beta', 'Gamma', 'Epsilon', 'Delta'])
    expect(namedNames(price)).toEqual(['Delta', 'Beta', 'Gamma', 'Alpha', 'Epsilon'])
    expect(price.groups.at(-1)).toMatchObject({ name: 'Others', billedEnergyKwh: 8, totalCostCents: 240 })
    expect(price.groups.at(-1)?.members?.map(({ name }) => name)).toEqual(['Free', 'Incomplete'])
    expect(getObservedProviderRateCtPerKwh(price.groups.at(-1)!)).toBe(30)
    expect(getObservedProviderRateCtPerKwh(partial.groups.at(-1)!)).toBeNull()
    expect(getObservedProviderRateCtPerKwh(price.groups.at(-1)!.members![0]!)).toBe(0)
    expect(price.groups.at(-1)?.members?.map(({ name }) => name)).toContain('Free')

    // Assert: Bar/list order, colors, and aggregate spend remain consistent through sorting.
    const colorsFor = (result: typeof energy) => Object.fromEntries(result.providerColors)
    expect(colorsFor(spending)).toEqual(colorsFor(energy))
    expect(colorsFor(price)).toEqual(colorsFor(energy))
    for (const result of [energy, spending, price]) {
      expect(result.barGroups).toEqual(result.groups)
      expect(result.groups.at(-1)?.isOthers).toBe(true)
      expect(result.groups.reduce((sum, group) => sum + (group.totalCostCents ?? 0), 0)).toBe(21770)
    }
  })

  it('sorts by the price including the base fee with unavailable prices last', () => {
    // Arrange: Alpha has the lowest observed rate, but not the lowest price.
    const groups: BillingProviderGroup[] = [
      { normalizedName: 'alpha', name: 'Alpha', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 40, totalCostCents: 1200, baseFee: { status: 'ready', feeCents: 1000 } },
      { normalizedName: 'beta', name: 'Beta', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 30, totalCostCents: 900, baseFee: { status: 'unavailable', problems: [{ reason: 'missing_tariff_history' }] } },
      { normalizedName: 'gamma', name: 'Gamma', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 20, totalCostCents: 1000 },
    ]

    // Act
    const sorted = groupBillingProviders(groups, 'bottom-dock', 'price')

    // Assert: 0,50 EUR, 0,55 EUR, unavailable.
    expect(sorted.groups.map(({ name }) => name)).toEqual(['Gamma', 'Alpha', 'Beta'])
  })

  it('pools energy, session costs and fees of Others before dividing', () => {
    // Arrange: Epsilon and Zeta are hidden; only Epsilon has a fee.
    const visible = ['alpha', 'beta', 'gamma', 'delta'].map((name): BillingProviderGroup => (
      { normalizedName: name, name, sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 100, totalCostCents: 4000 }
    ))
    const epsilon: BillingProviderGroup = { normalizedName: 'epsilon', name: 'Epsilon', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 10, totalCostCents: 400, baseFee: { status: 'ready', feeCents: 600 } }
    const zeta: BillingProviderGroup = { normalizedName: 'zeta', name: 'Zeta', sessionCount: 1, validBilledEnergySessionCount: 1, billedEnergyKwh: 30, totalCostCents: 1800 }
    const affectedZeta: BillingProviderGroup = { ...zeta, baseFee: { status: 'unavailable', problems: [{ reason: 'missing_tariff_history' }] } }

    // Act
    const others = groupBillingProviders([...visible, epsilon, zeta], 'bottom-dock').groups.at(-1)!
    const affectedOthers = groupBillingProviders([...visible, epsilon, affectedZeta], 'bottom-dock').groups.at(-1)!

    // Assert: (400 + 1800 + 600) ct / 40 kWh; averaging the member prices would give 80.
    expect(getProviderPriceInclBaseFeeCtPerKwh(others)).toBe(70)
    expect(getProviderPriceInclBaseFeeCtPerKwh(affectedOthers)).toBeNull()
    expect(getObservedProviderRateCtPerKwh(affectedOthers)).toBe(55)
    expect(getProviderPriceInclBaseFeeCtPerKwh(affectedOthers.members!.find(({ name }) => name === 'Epsilon')!)).toBe(100)
  })

  it('handles provider sets larger than the color palette deterministically', () => {
    // Arrange
    const breakdown = breakdownFor(Array.from({ length: 32 }, (_, index) => `Provider ${index}`))

    // Act
    const grouped = groupBillingProviders(breakdown.groups, 'sidebar')
    const visibleColors = grouped.groups.filter(({ isOthers }) => !isOthers).map(({ color }) => color)

    // Assert
    expect(visibleColors).toHaveLength(5)
    expect(grouped.providerColors.size).toBe(32)
    expect(visibleColors.every(Boolean)).toBe(true)
  })

  it('assigns distinct stable palette colors to the five common providers', () => {
    // Arrange
    const breakdown = breakdownFor(['Tesla', 'EnBW', 'PromoCharge', 'Cariqa', 'Electroverse'])

    // Act
    const colors = groupBillingProviders(breakdown.groups, 'sidebar').groups.map(({ color }) => color)

    // Assert
    expect(colors).toEqual(['#986CC7', '#8F694A', '#007AFF', '#E69F00', '#5B5FC7'])
    expect(new Set(colors).size).toBe(5)
  })

  it('keeps EWE Go color when Aral pulse enters or leaves selected provider data', () => {
    // Arrange
    const withAral = breakdownFor(['EWE Go', 'Aral pulse', 'Tesla'])
    const withoutAral = breakdownFor(['EWE Go', 'Tesla'])

    // Act
    const colorsWithAral = groupBillingProviders(withAral.groups, 'bottom-dock').providerColors
    const colorsWithoutAral = groupBillingProviders(withoutAral.groups, 'sidebar').providerColors

    // Assert
    expect(colorsWithAral.get('ewe go')).toBe('#007C91')
    expect(colorsWithoutAral.get('ewe go')).toBe(colorsWithAral.get('ewe go'))
  })

  it('keeps colors across selected periods with overlapping sessions and unrelated local edits', () => {
    // Arrange
    const sevenDays = createAnalyticsPeriod({ kind: 'preset', preset: '7-days' }, new Date('2026-07-15T12:00:00Z'))
    const thirtyDays = createAnalyticsPeriod({ kind: 'preset', preset: '30-days' }, new Date('2026-07-15T12:00:00Z'))
    const shortPeriod = breakdownFor(['EWE Go', 'Tesla'], sevenDays, '2026-07-14')
    const longPeriod = breakdownFor(['EWE Go', 'Tesla', 'Aral pulse'], thirtyDays, ['2026-07-14', '2026-07-14', '2026-06-20'])
    const locallyEdited = breakdownFor(['EWE Go', 'Tesla', 'A new local provider'], thirtyDays, ['2026-07-14', '2026-07-14', '2026-06-20'])

    // Act
    const shortColors = groupBillingProviders(shortPeriod.groups, 'bottom-dock').providerColors
    const longColors = groupBillingProviders(longPeriod.groups, 'sidebar').providerColors
    const editedColors = groupBillingProviders(locallyEdited.groups, 'sidebar').providerColors

    // Assert
    expect(shortPeriod.sessionCount).toBe(2)
    expect(longPeriod.sessionCount).toBe(3)
    expect(longColors.get('ewe go')).toBe(shortColors.get('ewe go'))
    expect(editedColors.get('ewe go')).toBe(shortColors.get('ewe go'))
    expect(editedColors.get('tesla')).toBe(shortColors.get('tesla'))
  })

  it('normalizes matching planned and ad-hoc provider snapshots to the same color', () => {
    // Arrange
    const adHoc = breakdownFor(['  EWE   Go  '], period, '2026-07-14', 'ad_hoc')
    const planned = breakdownFor(['eWe Go'], period, '2026-07-14', 'plan')

    // Act
    const adHocGroups = groupBillingProviders(adHoc.groups, 'sidebar')
    const plannedGroups = groupBillingProviders(planned.groups, 'sidebar')

    // Assert
    expect(adHoc.groups[0]?.normalizedName).toBe('ewe go')
    expect(planned.groups[0]?.normalizedName).toBe('ewe go')
    expect(plannedGroups.providerColors.get('ewe go')).toBe(adHocGroups.providerColors.get('ewe go'))
  })

  it('uses the dedicated neutral color for synthetic Others only', () => {
    // Arrange
    const breakdown = breakdownFor(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])

    // Act
    const grouped = groupBillingProviders(breakdown.groups, 'bottom-dock')

    // Assert
    expect(grouped.groups.at(-1)?.color).toBe('#8E8E93')
    expect(grouped.groups.filter((group) => !group.isOthers).every((group) => group.color !== '#8E8E93')).toBe(true)
  })
})
