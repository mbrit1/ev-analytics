import { describe, expect, it } from 'vitest'
import type { ChargingPlan } from './types'
import {
  buildLogicalTariffs,
  getLogicalTariffKey,
  resolveEffectivePlanForDate,
} from './logicalTariffs'

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`)

const buildPlan = (overrides: Partial<ChargingPlan> = {}): ChargingPlan => ({
  id: 'plan-1',
  user_id: 'user-1',
  provider_id: 'provider-1',
  name: 'Base Plan',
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

const buildPromotionChain = (): ChargingPlan[] => [
  buildPlan({
    id: 'base',
    valid_from: utc('2026-01-01'),
    valid_to: utc('2026-08-01'),
    ac_price_per_kwh: 49,
    dc_price_per_kwh: 59,
    roaming_ac_price_per_kwh: 69,
    roaming_dc_price_per_kwh: 79,
    monthly_base_fee: 499,
    session_fee: 99,
  }),
  buildPlan({
    id: 'promo',
    valid_from: utc('2026-08-01'),
    valid_to: utc('2026-09-01'),
    ac_price_per_kwh: 39,
    dc_price_per_kwh: 49,
    roaming_ac_price_per_kwh: 59,
    roaming_dc_price_per_kwh: 69,
    monthly_base_fee: 199,
    session_fee: 0,
  }),
  buildPlan({
    id: 'restore',
    valid_from: utc('2026-09-01'),
    valid_to: null,
    ac_price_per_kwh: 49,
    dc_price_per_kwh: 59,
    roaming_ac_price_per_kwh: 69,
    roaming_dc_price_per_kwh: 79,
    monthly_base_fee: 499,
    session_fee: 99,
  }),
]

/** The default fixture prices compared, with one of them changing. */
const pricesWith = (changedLabel: string, currentCents: number | null, upcomingCents: number | null) =>
  ([['Domestic AC', 49], ['Domestic DC', 59], ['Roaming AC', 69], ['Roaming DC', 79]] as const)
    .map(([label, cents]) => (
      label === changedLabel
        ? { label, currentCents, upcomingCents }
        : { label, currentCents: cents, upcomingCents: cents }
    ))

/** Test suite for logical tariff grouping and date-derived version roles. */
describe('logicalTariffs', () => {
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

  it('groups provider plus normalized name and resolves the effective boundary', () => {
    // Arrange: Build two adjacent versions whose names differ only by normalization.
    const versions = [
      buildPlan({ id: 'base', name: ' Lidl ', valid_from: utc('2026-01-01'), valid_to: utc('2026-08-15') }),
      buildPlan({ id: 'next', name: 'lidl', valid_from: utc('2026-08-15'), valid_to: null }),
    ]

    // Act: Resolve the logical key, boundary dates, and grouped logical tariffs.
    const logicalKey = getLogicalTariffKey(versions[0])
    const beforeBoundary = resolveEffectivePlanForDate(versions, utc('2026-08-14'))
    const onBoundary = resolveEffectivePlanForDate(versions, utc('2026-08-15'))
    const logicalTariffsBeforeBoundary = buildLogicalTariffs(versions, utc('2026-08-14'))
    const logicalTariffs = buildLogicalTariffs(versions, utc('2026-08-15'))

    // Assert: Identity is normalized and the half-open validity boundary switches on valid_to.
    expect(logicalKey).toBe('provider-1::lidl')
    expect(beforeBoundary?.id).toBe('base')
    expect(onBoundary?.id).toBe('next')
    expect(logicalTariffs).toHaveLength(1)
    expect(logicalTariffs[0]?.name).toBe('Lidl')
    expect(logicalTariffsBeforeBoundary[0]?.dateLabels).toEqual([])
    expect(logicalTariffsBeforeBoundary[0]?.upcomingVisibility).toEqual({ kind: 'none' })
  })

  it('hides the price preview more than 7 days before the new prices', () => {
    // Arrange: Build a current version and a successor 8 UTC days away.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2026-07-09'), dc_price_per_kwh: 49 }),
      buildPlan({ id: 'future', valid_from: utc('2026-07-09'), dc_price_per_kwh: 59 }),
    ]

    // Act: Build logical tariffs outside the preview window.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: Only the date line announces the change.
    expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
    expect(logical.dateLabels).toEqual(['Prices until 08 Jul 2026'])
  })

  it('compares all prices, unchanged ones included, inside the preview window', () => {
    // Arrange: Build a successor within 7 UTC days and change only DC fields.
    const versions = [
      buildPlan({
        id: 'current',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-07-06'),
        ac_price_per_kwh: 29,
        dc_price_per_kwh: 49,
        roaming_dc_price_per_kwh: 59,
      }),
      buildPlan({
        id: 'future',
        valid_from: utc('2026-07-06'),
        valid_to: null,
        ac_price_per_kwh: 29,
        dc_price_per_kwh: 53,
        roaming_dc_price_per_kwh: 63,
      }),
    ]

    // Act: Build logical tariffs inside the preview window.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: Every price is compared and fees that stay at zero are left out.
    expect(logical.upcomingVisibility).toEqual({
      kind: 'preview',
      effectiveDate: '2026-07-06',
      currentLabel: 'Until 05 Jul',
      upcomingLabel: 'From 06 Jul',
      rows: [
        { label: 'Domestic AC', currentCents: 29, upcomingCents: 29 },
        { label: 'Domestic DC', currentCents: 49, upcomingCents: 53 },
        { label: 'Roaming AC', currentCents: 69, upcomingCents: 69 },
        { label: 'Roaming DC', currentCents: 59, upcomingCents: 63 },
      ],
    })
  })

  it('does not treat affiliation changes as price preview changes', () => {
    // Arrange: Build a successor that only changes descriptive metadata.
    const versions = [
      buildPlan({
        id: 'current',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-07-06'),
        dc_price_per_kwh: 49,
        affiliation: 'member',
      }),
      buildPlan({
        id: 'future',
        valid_from: utc('2026-07-06'),
        valid_to: null,
        dc_price_per_kwh: 49,
        affiliation: 'fleet',
      }),
    ]

    // Act: Build logical tariffs inside the preview window.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: With no price change there is nothing to preview.
    expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
  })

  it('shows removals of optional price fields in the preview', () => {
    // Arrange: Build a successor that removes a roaming price after the current version.
    const versions = [
      buildPlan({
        id: 'current',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-07-06'),
        roaming_ac_price_per_kwh: 69,
      }),
      buildPlan({
        id: 'future',
        valid_from: utc('2026-07-06'),
        valid_to: null,
        roaming_ac_price_per_kwh: undefined,
      }),
    ]

    // Act: Build logical tariffs inside the preview window.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: The removed price is null, never zero.
    expect(logical.upcomingVisibility).toEqual({
      kind: 'preview',
      effectiveDate: '2026-07-06',
      currentLabel: 'Until 05 Jul',
      upcomingLabel: 'From 06 Jul',
      rows: pricesWith('Roaming AC', 69, null),
    })
  })

  it('applies the upcoming visibility thresholds at exact UTC day cutoffs', () => {
    // Arrange: Build a shared tariff pair and a table of cutoff cases.
    const cases = [
      {
        daysUntilChange: 0,
        expected: {
          kind: 'none' as const,
        },
      },
      {
        daysUntilChange: 7,
        expected: {
          kind: 'preview' as const,
          effectiveDate: '2026-07-08',
          upcomingLabel: 'From 08 Jul',
        },
      },
      {
        daysUntilChange: 8,
        expected: {
          kind: 'none' as const,
        },
      },
    ]

    for (const { daysUntilChange, expected } of cases) {
      // Act: Build logical tariffs at the exact UTC cutoff being verified.
      const changeDate = utc('2026-07-01')
      changeDate.setUTCDate(changeDate.getUTCDate() + daysUntilChange)
      const versions = [
        buildPlan({
          id: `current-${daysUntilChange}`,
          valid_from: utc('2026-01-01'),
          valid_to: changeDate,
          dc_price_per_kwh: 49,
        }),
        buildPlan({
          id: `future-${daysUntilChange}`,
          valid_from: changeDate,
          valid_to: null,
          dc_price_per_kwh: 59,
        }),
      ]

      const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

      // Assert: Each cutoff lands in the intended visibility bucket.
      expect(logical.upcomingVisibility.kind).toBe(expected.kind)
      expect(logical.upcomingVisibility).toMatchObject(expected)
    }
  })

  it('hides same-day preview for a first version without a predecessor', () => {
    // Arrange: Build a tariff whose first version starts today and has no prior version.
    const versions = [
      buildPlan({
        id: 'first',
        valid_from: utc('2026-07-01'),
        valid_to: null,
        dc_price_per_kwh: 59,
      }),
    ]

    // Act: Build logical tariffs on the first version's start date.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: No preview is emitted without a predecessor to compare against.
    expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
  })

  it.each(['2026-01-01', '2026-07-01'])(
    'lists the first prices of a tariff that has not started on %s',
    (today) => {
      // Arrange: A tariff whose only version starts on 4 July.
      const versions = [buildPlan({ id: 'first', valid_from: utc('2026-07-04') })]

      // Act: Build the logical tariff six months and three days ahead.
      const [logical] = buildLogicalTariffs(versions, utc(today))

      // Assert: The first prices are listed themselves, not previewed as a change.
      expect(logical.shownVersion?.id).toBe('first')
      expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
    },
  )

  it.each([
    { today: '2026-04-23', shown: undefined },
    { today: '2026-04-24', shown: 'late' },
  ])('lists the returning prices after a gap only in the last seven days, on $today', ({ today, shown }) => {
    // Arrange: A tariff that applied before and returns on 1 May.
    const versions = [
      buildPlan({ id: 'early', valid_to: utc('2026-03-01') }),
      buildPlan({ id: 'late', valid_from: utc('2026-05-01') }),
    ]

    // Act: Build the logical tariff during the gap.
    const [logical] = buildLogicalTariffs(versions, utc(today))

    // Assert: Prices that do not apply yet are listed only shortly before they do.
    expect(logical.dateLabels).toEqual(['Starts 01 May 2026'])
    expect(logical.shownVersion?.id).toBe(shown)
    expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
  })

  it('falls through to a later future version when the first same-day version has no predecessor', () => {
    // Arrange: Build a first version that starts today plus another version three days later.
    const versions = [
      buildPlan({
        id: 'today',
        valid_from: utc('2026-07-01'),
        valid_to: utc('2026-07-04'),
        dc_price_per_kwh: 59,
      }),
      buildPlan({
        id: 'future',
        valid_from: utc('2026-07-04'),
        valid_to: null,
        dc_price_per_kwh: 69,
      }),
    ]

    // Act: Build logical tariffs on the day the first version begins.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: The same-day first version is skipped and the later real upcoming change is surfaced.
    expect(logical.currentVersion?.id).toBe('today')
    expect(logical.nextVersion?.id).toBe('future')
    expect(logical.upcomingVisibility).toEqual({
      kind: 'preview',
      effectiveDate: '2026-07-04',
      currentLabel: 'Until 03 Jul',
      upcomingLabel: 'From 04 Jul',
      rows: pricesWith('Domestic DC', 59, 69),
    })
  })

  it('previews the successor on the day before it takes effect', () => {
    // Arrange: Build a price change with a different DC rate on the successor.
    const versions = [
      buildPlan({ id: 'current', valid_from: utc('2026-01-01'), valid_to: utc('2026-07-01'), dc_price_per_kwh: 49 }),
      buildPlan({ id: 'successor', valid_from: utc('2026-07-01'), valid_to: null, dc_price_per_kwh: 59 }),
    ]

    // Act: Build logical tariffs on the last day of the predecessor.
    const [logical] = buildLogicalTariffs(versions, utc('2026-06-30'))

    // Assert: The change is still upcoming.
    expect(logical.currentVersion?.id).toBe('current')
    expect(logical.upcomingVisibility).toEqual({
      kind: 'preview',
      effectiveDate: '2026-07-01',
      currentLabel: 'Until 30 Jun',
      upcomingLabel: 'From 01 Jul',
      rows: pricesWith('Domestic DC', 49, 59),
    })
  })

  it.each(['2026-07-01', '2026-07-02'])(
    'shows no update once the successor is in effect on %s',
    (today) => {
      // Arrange: Build a price change with no version after the successor.
      const versions = [
        buildPlan({ id: 'current', valid_from: utc('2026-01-01'), valid_to: utc('2026-07-01'), dc_price_per_kwh: 49 }),
        buildPlan({ id: 'successor', valid_from: utc('2026-07-01'), valid_to: null, dc_price_per_kwh: 59 }),
      ]

      // Act: Build logical tariffs on or after the effective date.
      const [logical] = buildLogicalTariffs(versions, utc(today))

      // Assert: The successor is current, nothing is upcoming, and history is intact.
      expect(logical.currentVersion?.id).toBe('successor')
      expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
      expect(logical.dateLabels).toEqual([])
      expect(logical.history.map((row) => row.plan.id)).toEqual(['current', 'successor'])
    },
  )

  it.each([
    {
      laterStart: '2026-07-08',
      expected: {
        kind: 'preview',
        effectiveDate: '2026-07-08',
        currentLabel: 'Until 07 Jul',
        upcomingLabel: 'From 08 Jul',
        rows: pricesWith('Domestic DC', 59, 49),
      },
    },
    { laterStart: '2026-07-09', expected: { kind: 'none' } },
  ])(
    'evaluates a later version starting $laterStart against the newly current one',
    ({ laterStart, expected }) => {
      // Arrange: Change today, then change back to the original rate later.
      const versions = [
        buildPlan({ id: 'current', valid_from: utc('2026-01-01'), valid_to: utc('2026-07-01'), dc_price_per_kwh: 49 }),
        buildPlan({ id: 'today', valid_from: utc('2026-07-01'), valid_to: utc(laterStart), dc_price_per_kwh: 59 }),
        buildPlan({ id: 'later', valid_from: utc(laterStart), valid_to: null, dc_price_per_kwh: 49 }),
      ]

      // Act: Build logical tariffs on the day the middle version takes effect.
      const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

      // Assert: Only the strictly future version is considered upcoming.
      expect(logical.currentVersion?.id).toBe('today')
      expect(logical.nextVersion?.id).toBe('later')
      expect(logical.upcomingVisibility).toEqual(expected)
    },
  )

  it.each([
    {
      situation: 'other prices follow directly',
      plans: [
        buildPlan({ id: 'current', valid_to: utc('2027-01-01') }),
        buildPlan({ id: 'next', valid_from: utc('2027-01-01'), dc_price_per_kwh: 65 }),
      ],
      today: '2026-10-01',
      expected: 'Prices until 31 Dec 2026',
    },
    {
      situation: 'the price comparison already dates the last day',
      plans: [
        buildPlan({ id: 'current', valid_to: utc('2027-01-01') }),
        buildPlan({ id: 'next', valid_from: utc('2027-01-01'), dc_price_per_kwh: 65 }),
      ],
      today: '2026-12-31',
      expected: null,
    },
    {
      situation: 'nothing follows',
      plans: [buildPlan({ valid_to: utc('2027-01-01') })],
      today: '2026-10-01',
      expected: 'Ends 31 Dec 2026',
    },
    {
      situation: 'the next version starts only after a gap',
      plans: [
        buildPlan({ id: 'current', valid_to: utc('2027-01-01') }),
        buildPlan({ id: 'later', valid_from: utc('2027-02-01') }),
      ],
      today: '2026-10-01',
      expected: 'Ends 31 Dec 2026',
    },
    {
      situation: 'it is the last day and nothing follows',
      plans: [buildPlan({ valid_to: utc('2027-01-01') })],
      today: '2026-12-31',
      expected: 'Ends today',
    },
    {
      situation: 'the tariff has not started',
      plans: [buildPlan({ valid_from: utc('2027-01-10') })],
      today: '2026-10-01',
      expected: 'Starts 10 Jan 2027',
    },
    {
      situation: 'no end date is known',
      plans: [buildPlan()],
      today: '2026-10-01',
      expected: null,
    },
  ])('describes the dates when $situation', ({ plans, today, expected }) => {
    // Arrange: Each table row supplies the stored versions and the UTC day.
    // Act: Build the logical tariff for the supplied UTC day.
    const [logical] = buildLogicalTariffs(plans, utc(today))

    // Assert: The date line states only known dates.
    expect(logical.dateLabels).toEqual(expected ? [expected] : [])
  })

  it('keeps the end date of an active promotion after the following prices are edited', () => {
    // Arrange: The prices after the promotion no longer match the prices before it.
    const [base, promo, restore] = buildPromotionChain()
    const versions = [base, promo, { ...restore, dc_price_per_kwh: 65 }]

    // Act: Build the logical tariff while the promotion is active.
    const [logical] = buildLogicalTariffs(versions, utc('2026-08-20'))

    // Assert: The date line does not depend on price matching.
    expect(logical.dateLabels).toEqual(['Prices until 31 Aug 2026'])
  })

  it('describes the normal prices while a promotion has not started', () => {
    // Arrange: Look at the chain before the promotion begins.
    const versions = buildPromotionChain()

    // Act: Build the logical tariff before the promotion.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: The line dates the prices on show, not the later promotion.
    expect(logical.currentVersion?.id).toBe('base')
    expect(logical.dateLabels).toEqual(['Prices until 31 Jul 2026'])
  })

  it('treats an increase that later returns like any other price change', () => {
    // Arrange: An increase followed by a return to the old prices.
    const versions = [
      buildPlan({ id: 'base', valid_to: utc('2026-08-01') }),
      buildPlan({ id: 'higher', valid_from: utc('2026-08-01'), valid_to: utc('2026-09-01'), dc_price_per_kwh: 89 }),
      buildPlan({ id: 'return', valid_from: utc('2026-09-01') }),
    ]

    // Act: Build the logical tariff while the higher prices apply.
    const [logical] = buildLogicalTariffs(versions, utc('2026-08-20'))

    // Assert: No version role is inferred from the prices.
    expect(logical.dateLabels).toEqual(['Prices until 31 Aug 2026'])
    expect(logical.history.map((row) => row.labels)).toEqual([['Past'], ['Current'], ['Scheduled']])
  })

  it.each([
    { change: 'only the notes', next: { notes: 'New contract text' } },
    { change: 'only the affiliation', next: { affiliation: 'fleet' } },
    {
      change: 'only how a missing price is stored',
      next: { roaming_ac_price_per_kwh: null as unknown as undefined },
    },
  ])('does not end the date line when $change changes', ({ next }) => {
    // Arrange: Two adjacent versions that cost the same.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2027-01-01'), roaming_ac_price_per_kwh: undefined }),
      buildPlan({ id: 'next', valid_from: utc('2027-01-01'), roaming_ac_price_per_kwh: undefined, ...next }),
    ]

    // Act: Build the logical tariff shortly before the second version starts.
    const [logical] = buildLogicalTariffs(versions, utc('2026-12-28'))

    // Assert: The prices have no known end and nothing about them is announced.
    expect(logical.dateLabels).toEqual([])
    expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
  })

  it.each([
    {
      situation: 'other prices follow the run',
      plans: [buildPlan({ id: 'later', valid_from: utc('2027-03-01'), dc_price_per_kwh: 65 })],
      expected: 'Prices until 28 Feb 2027',
    },
    { situation: 'nothing follows the run', plans: [], expected: 'Ends 28 Feb 2027' },
  ])('dates the last day of a run when $situation', ({ plans, expected }) => {
    // Arrange: Two versions with the same prices form one run until 1 March.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2027-01-01') }),
      buildPlan({ id: 'same-prices', valid_from: utc('2027-01-01'), valid_to: utc('2027-03-01') }),
      ...plans,
    ]

    // Act: Build the logical tariff while the first version of the run applies.
    const [logical] = buildLogicalTariffs(versions, utc('2026-10-01'))

    // Assert: The date line skips the boundary where nothing changes.
    expect(logical.dateLabels).toEqual([expected])
  })

  it.each([
    { today: '2027-02-21', dateLabels: ['Prices until 28 Feb 2027'], expected: { kind: 'none' } },
    {
      today: '2027-02-22',
      dateLabels: [],
      expected: {
        kind: 'preview',
        effectiveDate: '2027-03-01',
        currentLabel: 'Until 28 Feb',
        upcomingLabel: 'From 01 Mar',
        rows: pricesWith('Domestic DC', 59, 65),
      },
    },
  ])('previews a price change behind a same-price version on $today', ({ today, dateLabels, expected }) => {
    // Arrange: A same-price version starts before the price change on 1 March.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2027-02-26') }),
      buildPlan({ id: 'same-prices', valid_from: utc('2027-02-26'), valid_to: utc('2027-03-01') }),
      buildPlan({ id: 'change', valid_from: utc('2027-03-01'), dc_price_per_kwh: 65 }),
    ]

    // Act: Build the logical tariff on either side of the seven-day window.
    const [logical] = buildLogicalTariffs(versions, utc(today))

    // Assert: The comparison takes over the date from the date line.
    expect(logical.dateLabels).toEqual(dateLabels)
    expect(logical.upcomingVisibility).toEqual(expected)
  })

  it.each([
    {
      situation: 'other prices follow the first run',
      following: [buildPlan({ id: 'higher', valid_from: utc('2027-03-01'), dc_price_per_kwh: 65 })],
      expected: ['Starts 10 Jan 2027', 'Prices until 28 Feb 2027'],
    },
    {
      situation: 'nothing follows the first run',
      following: [],
      expected: ['Starts 10 Jan 2027', 'Ends 28 Feb 2027'],
    },
  ])('adds the end of the first run before the start when $situation', ({ following, expected }) => {
    // Arrange: A tariff that has not started, with one price run of two versions.
    const versions = [
      buildPlan({ id: 'first', valid_from: utc('2027-01-10'), valid_to: utc('2027-02-01') }),
      buildPlan({ id: 'same-prices', valid_from: utc('2027-02-01'), valid_to: utc('2027-03-01') }),
      ...following,
    ]

    // Act: Build the logical tariff months before it starts.
    const [logical] = buildLogicalTariffs(versions, utc('2026-10-01'))

    // Assert: The start leads and the run's last day follows.
    expect(logical.dateLabels).toEqual(expected)
  })

  it('states only the start of a tariff that returns after a gap, even when it ends', () => {
    // Arrange: A tariff that applied before and returns for a limited time.
    const versions = [
      buildPlan({ id: 'early', valid_to: utc('2026-03-01') }),
      buildPlan({ id: 'late', valid_from: utc('2026-05-01'), valid_to: utc('2026-06-01') }),
    ]

    // Act: Build the logical tariff during the gap.
    const [logical] = buildLogicalTariffs(versions, utc('2026-04-01'))

    // Assert: A returning tariff states no end date.
    expect(logical.dateLabels).toEqual(['Starts 01 May 2026'])
  })

  it('previews a later price change of a tariff that has not started', () => {
    // Arrange: A tariff starts tomorrow and changes its DC price four days later.
    const versions = [
      buildPlan({ id: 'first', valid_from: utc('2026-07-02'), valid_to: utc('2026-07-06') }),
      buildPlan({ id: 'change', valid_from: utc('2026-07-06'), dc_price_per_kwh: 65 }),
    ]

    // Act: Build the logical tariff the day before it starts.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: The first prices are listed and only the change is previewed.
    expect(logical.shownVersion?.id).toBe('first')
    expect(logical.upcomingVisibility).toEqual({
      kind: 'preview',
      effectiveDate: '2026-07-06',
      currentLabel: 'Until 05 Jul',
      upcomingLabel: 'From 06 Jul',
      rows: pricesWith('Domestic DC', 59, 65),
    })
  })

  it('does not let a run skip over an overlapping version with other prices', () => {
    // Arrange: Stored versions overlap, and the later one repeats the current prices.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2026-07-01') }),
      buildPlan({ id: 'overlapping', valid_from: utc('2026-06-01'), dc_price_per_kwh: 99 }),
      buildPlan({ id: 'same-prices', valid_from: utc('2026-07-01') }),
    ]

    // Act: Build the logical tariff four days before the overlapping prices start.
    const [logical] = buildLogicalTariffs(versions, utc('2026-05-28'))

    // Assert: The upcoming price change stays visible.
    expect(logical.upcomingVisibility).toEqual({
      kind: 'preview',
      effectiveDate: '2026-06-01',
      currentLabel: 'Until 30 Jun',
      upcomingLabel: 'From 01 Jun',
      rows: pricesWith('Domestic DC', 59, 99),
    })
  })

  it('does not report a removal for a price that neither version has', () => {
    // Arrange: Synced rows can carry null where local rows omit the price.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2026-07-06'), roaming_ac_price_per_kwh: null as unknown as undefined }),
      buildPlan({ id: 'future', valid_from: utc('2026-07-06'), roaming_ac_price_per_kwh: undefined }),
    ]

    // Act: Build logical tariffs inside the preview window.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: Both values are unavailable, so nothing changed.
    expect(logical.upcomingVisibility).toEqual({ kind: 'none' })
  })

  it.each([
    { returns: '2026-07-05', pause: 'Not available 04 Jul' },
    { returns: '2026-07-07', pause: 'Not available 04 – 06 Jul' },
  ])('names the days without prices before new prices on $returns', ({ returns, pause }) => {
    // Arrange: The current prices end on 3 July and others start after a gap.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2026-07-04') }),
      buildPlan({ id: 'later', valid_from: utc(returns), dc_price_per_kwh: 65 }),
    ]

    // Act: Build the logical tariff inside the preview window.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: The gap is stated rather than implied by the two column dates.
    expect(logical.dateLabels).toEqual([pause])
    expect(logical.upcomingVisibility).toMatchObject({ kind: 'preview', currentLabel: 'Until 03 Jul' })
  })

  it('compares a fee that starts or ends, with zero as a known amount', () => {
    // Arrange: The base fee is dropped and a session fee is introduced.
    const versions = [
      buildPlan({ id: 'current', valid_to: utc('2026-07-06'), monthly_base_fee: 499 }),
      buildPlan({ id: 'next', valid_from: utc('2026-07-06'), session_fee: 99 }),
    ]

    // Act: Build the logical tariff inside the preview window.
    const [logical] = buildLogicalTariffs(versions, utc('2026-07-01'))

    // Assert: Both fees are listed once either side charges them.
    expect(logical.upcomingVisibility).toMatchObject({
      rows: expect.arrayContaining([
        { label: 'Monthly Base Fee', currentCents: 499, upcomingCents: 0 },
        { label: 'Session Fee', currentCents: 0, upcomingCents: 99 },
      ]),
    })
  })

  it.each([
    { today: '2026-12-30', endsToday: false },
    { today: '2026-12-31', endsToday: true },
  ])('marks the last day of a tariff on $today as $endsToday', ({ today, endsToday }) => {
    // Arrange: A tariff that nothing follows.
    const versions = [buildPlan({ valid_to: utc('2027-01-01') })]

    // Act: Build the logical tariff around its last day.
    const [logical] = buildLogicalTariffs(versions, utc(today))

    // Assert: Only the last day itself is marked.
    expect(logical.endsToday).toBe(endsToday)
  })

  it('returns no effective version for a gap', () => {
    // Arrange: Build two versions with a validity gap between them.
    const versions = [
      buildPlan({ id: 'early', valid_from: utc('2026-01-01'), valid_to: utc('2026-03-01') }),
      buildPlan({ id: 'late', valid_from: utc('2026-05-01'), valid_to: null }),
    ]

    // Act: Resolve the effective plan inside the gap.
    const effective = resolveEffectivePlanForDate(versions, utc('2026-04-01'))

    // Assert: No version is effective during the uncovered period.
    expect(effective).toBeNull()
  })

  it('keeps an unnamed tariff as a valid provider-scoped identity', () => {
    // Arrange: Build a whitespace-only tariff name for a real provider.
    const versions = [
      buildPlan({ id: 'unnamed', provider_id: 'provider-1', name: '   ' }),
    ]

    // Act: Derive the logical key and grouped logical tariff.
    const logicalKey = getLogicalTariffKey(versions[0])
    const [logical] = buildLogicalTariffs(versions, utc('2026-06-13'))

    // Assert: Unnamed tariffs still group correctly within the provider scope.
    expect(logicalKey).toBe('provider-1::')
    expect(logical.name).toBe('')
  })

  it('hydrates iso string dates before grouping logical tariffs', () => {
    // Arrange: Simulate plans hydrated from local sync with serialized ISO dates.
    const versions = [
      buildPlan({
        id: 'base',
        valid_from: '2026-01-01T00:00:00.000Z' as unknown as Date,
        valid_to: '2026-08-15T00:00:00.000Z' as unknown as Date,
        created_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
        updated_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
      }),
      buildPlan({
        id: 'next',
        valid_from: '2026-08-15T00:00:00.000Z' as unknown as Date,
        valid_to: null,
        created_at: '2026-08-15T00:00:00.000Z' as unknown as Date,
        updated_at: '2026-08-15T00:00:00.000Z' as unknown as Date,
      }),
    ]

    // Act: Build grouped tariffs and resolve the active version on the boundary.
    const [logical] = buildLogicalTariffs(versions, utc('2026-08-15'))

    // Assert: Serialized dates are coerced back into Date objects before comparison.
    expect(logical.currentVersion?.id).toBe('next')
    expect(logical.versions.every((plan) => plan.valid_from instanceof Date)).toBe(true)
    expect(logical.history[0]?.startDate).toBe('2026-01-01')
  })

  it('keeps an empty future row in the snapshot without scheduling prices or extending retirement', () => {
    // Arrange
    const ended = buildPlan({ valid_to: utc('2026-04-01'), monthly_base_fee: 499 })
    const empty = buildPlan({ id: 'empty', valid_from: utc('2026-09-01'), valid_to: utc('2026-09-01') })

    // Act
    const [tariff] = buildLogicalTariffs([ended, empty], utc('2026-06-01'))

    // Assert
    expect(tariff.lifecycle).toMatchObject({ kind: 'retired', finalActiveDate: '2026-03-31', finalEffectiveVersion: ended })
    expect(tariff.nextVersion).toBeNull()
    expect(tariff.dateLabels).toEqual([])
    expect(tariff.versions).toEqual([ended, empty])
  })

  it('derives lifecycle and final effective history from non-deleted UTC intervals', () => {
    // Arrange: Cover active, scheduled, ending-today, retired, and historical timeline shapes.
    const cases = [
      {
        name: 'current open-ended tariff',
        plans: [
          buildPlan({
            id: 'current',
            valid_from: utc('2026-01-01'),
            valid_to: null,
          }),
        ],
        today: utc('2026-08-16'),
        expected: {
          kind: 'current',
          finalEffectiveVersionId: 'current',
          finalActiveDate: null,
        },
      },
      {
        name: 'gap with an open-ended future version',
        plans: [
          buildPlan({
            id: 'expired',
            valid_from: utc('2026-01-01'),
            valid_to: utc('2026-06-01'),
          }),
          buildPlan({
            id: 'scheduled',
            valid_from: utc('2026-09-01'),
            valid_to: null,
          }),
        ],
        today: utc('2026-08-16'),
        expected: {
          kind: 'scheduled',
          finalEffectiveVersionId: 'scheduled',
          finalActiveDate: null,
        },
      },
      {
        name: 'version whose exclusive end is the next UTC day',
        plans: [
          buildPlan({
            id: 'ending-today',
            valid_from: utc('2026-01-01'),
            valid_to: utc('2026-08-17'),
          }),
        ],
        today: utc('2026-08-16'),
        expected: {
          kind: 'ending_today',
          finalEffectiveVersionId: 'ending-today',
          finalActiveDate: '2026-08-16',
        },
      },
      {
        name: 'the next UTC day after a final exclusive boundary',
        plans: [
          buildPlan({
            id: 'retired-next-day',
            valid_from: utc('2026-01-01'),
            valid_to: utc('2026-08-17'),
          }),
        ],
        today: utc('2026-08-17'),
        expected: {
          kind: 'retired',
          finalEffectiveVersionId: 'retired-next-day',
          finalActiveDate: '2026-08-16',
        },
      },
      {
        name: 'promotion followed by a scheduled restoration',
        plans: buildPromotionChain(),
        today: utc('2026-08-20'),
        expected: {
          kind: 'current',
          finalEffectiveVersionId: 'restore',
          finalActiveDate: null,
        },
      },
      {
        name: 'unnamed fully expired history',
        plans: [
          buildPlan({
            id: 'unnamed-expired',
            name: '   ',
            valid_from: utc('2026-01-01'),
            valid_to: utc('2026-02-01'),
          }),
        ],
        today: utc('2026-08-16'),
        expected: {
          kind: 'retired',
          finalEffectiveVersionId: 'unnamed-expired',
          finalActiveDate: '2026-01-31',
        },
      },
      {
        name: 'ISO-hydrated fully expired history with a deleted future successor',
        plans: [
          buildPlan({
            id: 'iso-expired',
            valid_from: '2026-01-01T00:00:00.000Z' as unknown as Date,
            valid_to: '2026-08-17T00:00:00.000Z' as unknown as Date,
            created_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
            updated_at: '2026-01-01T00:00:00.000Z' as unknown as Date,
          }),
          buildPlan({
            id: 'deleted-future',
            valid_from: utc('2026-09-01'),
            valid_to: null,
            deleted_at: utc('2026-08-16'),
          }),
        ],
        today: utc('2026-08-17'),
        expected: {
          kind: 'retired',
          finalEffectiveVersionId: 'iso-expired',
          finalActiveDate: '2026-08-16',
        },
      },
    ]

    for (const { name, plans, today, expected } of cases) {
      // Act: Derive the logical tariff lifecycle at the supplied UTC day.
      const [logical] = buildLogicalTariffs(plans, today)

      // Assert: The lifecycle exposes the presentation-ready final effective version and inclusive date.
      expect(logical.lifecycle, name).toEqual({
        kind: expected.kind,
        finalEffectiveVersion: expect.objectContaining({ id: expected.finalEffectiveVersionId }),
        finalActiveDate: expected.finalActiveDate,
      })
    }
  })

  it('keeps lifecycle derivation scoped to each normalized provider identity', () => {
    // Arrange: Build separate normalized-name identities with independent final histories.
    const plans = [
      buildPlan({
        id: 'provider-one-current',
        provider_id: 'provider-1',
        name: ' Lidl ',
        valid_from: utc('2026-01-01'),
        valid_to: null,
      }),
      buildPlan({
        id: 'provider-two-retired',
        provider_id: 'provider-2',
        name: 'lidl',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-08-17'),
      }),
    ]

    // Act: Group the timelines and derive their lifecycle contracts after the second one ends.
    const logicalTariffs = buildLogicalTariffs(plans, utc('2026-08-17'))

    // Assert: Grouping and normalized identity remain intact while each lifecycle uses only its own history.
    expect(logicalTariffs).toHaveLength(2)
    expect(logicalTariffs.map((logical) => ({
      key: logical.key,
      name: logical.name,
      lifecycle: logical.lifecycle,
    }))).toEqual([
      {
        key: 'provider-1::lidl',
        name: 'Lidl',
        lifecycle: {
          kind: 'current',
          finalEffectiveVersion: expect.objectContaining({ id: 'provider-one-current' }),
          finalActiveDate: null,
        },
      },
      {
        key: 'provider-2::lidl',
        name: 'lidl',
        lifecycle: {
          kind: 'retired',
          finalEffectiveVersion: expect.objectContaining({ id: 'provider-two-retired' }),
          finalActiveDate: '2026-08-16',
        },
      },
    ])
  })
})
