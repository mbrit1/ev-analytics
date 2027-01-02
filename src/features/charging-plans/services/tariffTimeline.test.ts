import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, type ChargingPlan, type ChargingSession, type ProviderPlanSelection } from '../../../infra/db';
import { formatLongDisplayDate } from '../model/logicalTariffs';
import { TariffChangeRefusedError } from '../model/tariffChangeRefusal';
import { snapshotTariffVersions } from '../model/tariffTimelineRules';
import { AddPaidTariffOverlapError } from '../model/paidTariffSwitch';
import type { OpenedTariff, SwitchPaidTariffChange } from '../model/tariffChanges';
import { ProviderReferenceUnavailableError } from './providerService';
import { changeTariff } from './tariffTimeline';
import 'fake-indexeddb/auto';

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

const buildPlan = (overrides: Partial<ChargingPlan> = {}): ChargingPlan => ({
  id: 'current',
  user_id: 'user-1',
  provider_id: 'provider-1',
  name: 'Lidl',
  valid_from: utc('2026-01-01'),
  valid_to: null,
  ac_price_per_kwh: 49,
  monthly_base_fee: 0,
  session_fee: 0,
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
  ...overrides,
});

const details = {
  prices: { ac_price_per_kwh: 39, monthly_base_fee: 0, session_fee: 0 }, affiliation: undefined, notes: undefined,
};
const paidDetails = { ...details, prices: { ...details.prices, monthly_base_fee: 999 } };

/** Captures the tariff as a form or confirmation does when the user opens it. */
const openTariff = async (name = 'Lidl'): Promise<OpenedTariff> => ({
  userId: 'user-1',
  providerId: 'provider-1',
  name,
  openedVersions: snapshotTariffVersions(
    await db.charging_plans.filter((plan) => plan.name === name && !plan.deleted_at).toArray(),
  ),
});

const addTariff = (plan: ChargingPlan) => changeTariff({ kind: 'add', plan });
/** Edits the prices and, like the form, sends the end date as it was unless another one is given. */
const editCurrent = (tariff: OpenedTariff, overrides: { validTo?: Date | null; name?: string } = {}) => {
  const validTo = tariff.openedVersions.find((version) => version.id === 'current')?.valid_to ?? null;

  return changeTariff({
    kind: 'edit-current', tariff, versionId: 'current', name: tariff.name, validTo, ...details, ...overrides,
  });
};
const editUpcoming = (tariff: OpenedTariff) => (
  changeTariff({ kind: 'edit-upcoming', tariff, versionId: 'upcoming', name: tariff.name, ...details })
);
const addVersion = (tariff: OpenedTariff) => (
  changeTariff({ kind: 'add-version', tariff, validFrom: utc('2026-10-01'), validTo: null, ...details })
);
const removeUpcoming = (tariff: OpenedTariff) => (
  changeTariff({ kind: 'remove-upcoming', tariff, versionId: 'upcoming' })
);
const addPromotion = (tariff: OpenedTariff) => changeTariff({
  kind: 'add-promotion', tariff, firstDay: utc('2026-09-10'), lastDay: utc('2026-09-20'), prices: details.prices,
});
const retire = (tariff: OpenedTariff) => changeTariff({ kind: 'retire', tariff, lastDay: utc('2026-08-16') });
const switchAway = (tariff: OpenedTariff) => changeTariff({
  kind: 'switch-paid',
  incumbentVersionId: 'current',
  tariff,
  plan: buildPlan({
    id: 'candidate', name: 'New', valid_from: utc('2026-08-20'), valid_to: utc('2026-09-01'), monthly_base_fee: 999,
  }),
});
const deleteTariff = (tariff: OpenedTariff) => changeTariff({ kind: 'delete', tariff });

type ChangeOpenedTariff = (tariff: OpenedTariff) => Promise<void>;

const everyChangeButDelete: [string, ChangeOpenedTariff][] = [
  ['editing current prices', editCurrent],
  ['editing upcoming prices', editUpcoming],
  ['adding a version', addVersion],
  ['removing upcoming prices', removeUpcoming],
  ['adding a promotion', addPromotion],
  ['retiring', retire],
  ['switching to another paid tariff', switchAway],
];
const everyChange: [string, ChangeOpenedTariff][] = [...everyChangeButDelete, ['deleting', deleteTariff]];
const everyWrite: [string, ChangeOpenedTariff][] = [
  ...everyChange,
  ['adding a tariff', () => addTariff(buildPlan({ id: 'new', name: 'New' }))],
];

const selection: ProviderPlanSelection = {
  id: 'selection',
  user_id: 'user-1',
  provider_id: 'provider-1',
  tariff_plan_id: 'current',
  valid_from: utc('2026-01-01'),
  valid_to: null,
  price_snapshot: { label: 'Lidl', kWhPrice: 49 },
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
};

const seedHealthyTariff = () => db.charging_plans.bulkAdd([
  buildPlan({ valid_to: utc('2026-09-01'), monthly_base_fee: 499 }),
  buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01') }),
]);

/** The current prices have no end although the next ones start in September. */
const seedOverlappingTariff = () => db.charging_plans.bulkAdd([
  buildPlan(),
  buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01') }),
]);

const storedState = () => Promise.all([
  db.providers.toArray(), db.charging_plans.toArray(), db.provider_plan_selections.toArray(), db.sync_outbox.toArray(), db.sessions.toArray(),
]);

const expectRefusal = async (
  change: () => Promise<void>,
  reason: TariffChangeRefusedError['reason'],
  message?: string,
): Promise<void> => {
  const before = await storedState();
  const refusal = await change().then(() => null, (error: unknown) => error);

  expect(refusal).toBeInstanceOf(TariffChangeRefusedError);
  expect(refusal).toMatchObject({ reason, ...(message == null ? {} : { message }) });
  expect(await storedState()).toEqual(before);
};

/**
 * Rules that hold for every change to a tariff timeline, whichever operation
 * makes it: nothing outdated is overwritten, no overlap survives, no edit opens
 * a gap, and a refusal writes neither versions nor queue entries.
 */
describe('tariff timeline rules', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-08-16T12:00:00.000Z') });
    await Promise.all([
      db.providers.clear(), db.charging_plans.clear(), db.provider_plan_selections.clear(), db.sessions.clear(),
      db.sync_outbox.clear(),
    ]);
    await db.providers.add({
      id: 'provider-1', user_id: 'user-1', name: 'Provider', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01'),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['Max', 'Pro'])('can edit and retire paid prices added over an empty period of %s', async (name) => {
    // Arrange: An older app accepted a paid version that never applied.
    const boundary = utc('2026-06-01');
    await db.charging_plans.add(buildPlan({
      id: 'empty', name, valid_from: boundary, valid_to: boundary, monthly_base_fee: 499,
    }));

    // Act
    await addTariff(buildPlan({ name: 'Pro', monthly_base_fee: 999 }));
    await changeTariff({
      kind: 'edit-current', tariff: await openTariff('Pro'), versionId: 'current', name: 'Pro', validTo: null, ...paidDetails,
    });
    await retire(await openTariff('Pro'));

    // Assert
    expect(await db.charging_plans.get('current')).toMatchObject({
      ac_price_per_kwh: 39, monthly_base_fee: 999, valid_to: utc('2026-08-17'),
    });
    expect(await db.charging_plans.get('empty')).toMatchObject({ valid_from: boundary, valid_to: boundary });
  });

  it.each<[string, string, ChangeOpenedTariff]>([
    ['new prices', '2026-10-01', addVersion],
    ['a promotion', '2026-09-10', addPromotion],
    ['restored prices', '2026-09-21', addPromotion],
  ])('refuses %s starting on a stored empty row before queuing any changes', async (_label, date, change) => {
    // Arrange
    const boundary = utc(date);
    await db.charging_plans.bulkAdd([buildPlan(), buildPlan({ id: 'empty', valid_from: boundary, valid_to: boundary })]);
    const opened = await openTariff();

    // Act and Assert
    await expectRefusal(() => change(opened), 'dates');
  });

  it('reserves the start of an empty row for adds, renames and paid switch confirmation', async () => {
    // Arrange: An empty row appeared under the destination name after the offer.
    const start = utc('2026-08-20');
    await db.charging_plans.add(buildPlan({ monthly_base_fee: 499 }));
    const opened = await openTariff();
    await db.charging_plans.add(buildPlan({ id: 'empty', name: 'NEW', valid_from: start, valid_to: start }));

    // Act and Assert: No attempted replacement can shorten the paid prices.
    await expectRefusal(() => switchAway(opened), 'dates');
    await expectRefusal(() => addTariff(buildPlan({ id: 'added', name: 'New', valid_from: start, monthly_base_fee: 999 })), 'dates');
    await db.charging_plans.add(buildPlan({ id: 'past', name: 'New', valid_from: utc('2026-01-01'), valid_to: utc('2026-01-01') }));
    await expectRefusal(() => editCurrent(opened, { name: 'New' }), 'dates');
  });

  it('continues earlier prices across empty rows when removing upcoming prices', async () => {
    // Arrange: An empty row in each tariff must neither truncate the continuation nor charge a fee.
    await seedHealthyTariff();
    const boundary = utc('2026-10-01');
    const empty = buildPlan({ id: 'empty', valid_from: boundary, valid_to: boundary });
    await db.charging_plans.bulkAdd([empty, { ...empty, id: 'other', name: 'Max', monthly_base_fee: 499 }]);

    // Act
    await removeUpcoming(await openTariff());

    // Assert
    expect((await db.charging_plans.get('current'))?.valid_to).toBeNull();
    expect(await db.charging_plans.get('empty')).toEqual(empty);
    expect(await db.sync_outbox.count()).toBe(2);
  });

  it('refuses a stale edit even when only an empty row changed', async () => {
    // Arrange
    const boundary = utc('2026-10-01');
    await db.charging_plans.bulkAdd([buildPlan(), buildPlan({ id: 'empty', valid_from: boundary, valid_to: boundary })]);
    const opened = await openTariff();

    // Act
    await db.charging_plans.update('empty', { updated_at: utc('2026-08-16') });

    // Assert
    await expectRefusal(() => editCurrent(opened), 'changed');
  });

  describe('changed since opened', () => {
    it.each(everyChange)('refuses %s when another version changed meanwhile', async (_name, change) => {
      // Arrange: Open the tariff, then let sync bring in a newer upcoming version.
      await seedHealthyTariff();
      const opened = await openTariff();
      await db.charging_plans.update('upcoming', { notes: 'From another device', updated_at: utc('2026-08-16') });

      // Act and Assert: The change names the way back and writes nothing.
      await expectRefusal(
        () => change(opened),
        'changed',
        'This tariff changed since you opened it. Return to the tariff list and open it again.',
      );
    });

    it.each<[string, Partial<ChargingPlan>]>([
      ['start', { valid_from: utc('2026-02-01') }],
      ['end', { valid_to: utc('2026-08-25') }],
    ])('refuses a change when only the %s of a version differs', async (_name, stored) => {
      // Arrange: The dates changed without a newer timestamp.
      await seedHealthyTariff();
      const opened = await openTariff();
      await db.charging_plans.update('current', stored);

      // Act and Assert: The user would be changing dates they have not seen.
      await expectRefusal(() => editUpcoming(opened), 'changed');
    });

    it('refuses a change when a version was added or removed meanwhile', async () => {
      // Arrange: Open a tariff with two versions.
      await seedHealthyTariff();
      const opened = await openTariff();

      // Act and Assert: One version less, then a different second version.
      await db.charging_plans.update('upcoming', { deleted_at: utc('2026-08-16') });
      await expectRefusal(() => editCurrent(opened), 'changed');
      await db.charging_plans.add(buildPlan({ id: 'replacement', valid_from: utc('2026-09-01') }));
      await expectRefusal(() => editCurrent(opened), 'changed');
    });

    it.each(everyChange)('accepts %s after a sync that changed nothing', async (_name, change) => {
      // Arrange: Open the tariff, then let sync write back identical rows.
      await seedHealthyTariff();
      const opened = await openTariff();
      await db.charging_plans.bulkPut(structuredClone(await db.charging_plans.toArray()));

      // Act: Save the change.
      await change(opened);

      // Assert: It is stored and queued.
      expect(await db.sync_outbox.count()).toBeGreaterThan(0);
    });
  });

  describe('overlap', () => {
    it.each([
      ['editing current prices', editCurrent],
      ['editing upcoming prices', editUpcoming],
      ['adding a version', addVersion],
      ['adding a promotion', addPromotion],
    ])('refuses %s while the tariff has overlapping versions', async (_name, change) => {
      // Arrange: Store a timeline that already overlaps.
      await seedOverlappingTariff();
      const opened = await openTariff();

      // Act and Assert: The refusal names the dates and the fix.
      await expectRefusal(
        () => change(opened),
        'overlap',
        `The prices of “Lidl” from 01 Jan 2026 and from ${formatLongDisplayDate(utc('2026-09-01'))} overlap. In Edit Tariff, set “Valid to” to 31 Aug 2026.`,
      );
    });

    it('accepts and queues the end date that repairs the overlap', async () => {
      // Arrange: Store a timeline that already overlaps.
      await seedOverlappingTariff();

      // Act: End the current prices the day before the next ones start.
      await editCurrent(await openTariff(), { validTo: utc('2026-09-01') });

      // Assert: The corrected version is stored and is the first to reach the server.
      expect(await db.charging_plans.get('current')).toMatchObject({ valid_to: utc('2026-09-01'), ac_price_per_kwh: 39 });
      const [first] = await db.sync_outbox.orderBy('id').toArray();
      expect(first).toMatchObject({ action: 'UPDATE', payload: { id: 'current', valid_to: utc('2026-09-01') } });
    });

    it('accepts a repair that uncovers a gap the overlap was hiding', async () => {
      // Arrange: Open-ended prices run over a pause between two later versions.
      await db.charging_plans.bulkAdd([
        buildPlan(),
        buildPlan({ id: 'short', valid_from: utc('2026-10-01'), valid_to: utc('2026-10-11') }),
        buildPlan({ id: 'later', valid_from: utc('2026-11-01') }),
      ]);
      const opened = await openTariff();

      // Act: Follow the end date that the refusal of an unchanged save names.
      await expectRefusal(
        () => editCurrent(opened),
        'overlap',
        `The prices of “Lidl” from 01 Jan 2026 and from 01 Oct 2026 overlap. In Edit Tariff, set “Valid to” to ${formatLongDisplayDate(utc('2026-09-30'))}.`,
      );
      await editCurrent(opened, { validTo: utc('2026-10-01') });

      // Assert: The repair is stored.
      expect((await db.charging_plans.get('current'))?.valid_to).toEqual(utc('2026-10-01'));
    });

    it('does not suggest the unchanged end date when a repair ends too early', async () => {
      // Arrange: Store a timeline that already overlaps.
      await seedOverlappingTariff();
      const opened = await openTariff();

      // Act and Assert: Leaving the end date as it was would be refused as an overlap.
      await expectRefusal(
        () => editCurrent(opened, { validTo: utc('2026-08-21') }),
        'gap',
        'This would leave no prices from 21 Aug 2026 to 31 Aug 2026. Set “Valid to” to 31 Aug 2026.',
      );
    });

    it('names the repairing end date when the edit also renames the tariff', async () => {
      // Arrange: Store a timeline that already overlaps.
      await seedOverlappingTariff();
      const opened = await openTariff();

      // Act and Assert: The advice comes from the stored tariff, not from the new name.
      await expectRefusal(
        () => editCurrent(opened, { name: 'New' }),
        'overlap',
        `The prices of “Lidl” from 01 Jan 2026 and from ${formatLongDisplayDate(utc('2026-09-01'))} overlap. In Edit Tariff, set “Valid to” to 31 Aug 2026.`,
      );
    });

    it('says when overlapping upcoming prices become editable', async () => {
      // Arrange: Only the current version's end can be edited, and the overlap lies ahead.
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-10-01') }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-10-01') }),
        buildPlan({ id: 'later', valid_from: utc('2026-11-01') }),
      ]);
      const opened = await openTariff();

      // Act and Assert: Deleting is an option, not the only way out.
      await expectRefusal(
        () => editCurrent(opened),
        'overlap',
        'The prices of “Lidl” from 01 Oct 2026 and from 01 Nov 2026 overlap. You can correct this in Edit Tariff from 01 Oct 2026, or delete the tariff and add it again now.',
      );
    });

    it('points at deletion when the overlapping older version has already ended', async () => {
      // Arrange: Ended prices can no longer be edited, so their end date cannot be moved.
      await db.charging_plans.bulkAdd([
        buildPlan({ id: 'ended', valid_from: utc('2025-01-01'), valid_to: utc('2026-02-01') }),
        buildPlan(),
      ]);
      const opened = await openTariff();

      // Act and Assert: Editing is refused, deleting still works.
      await expectRefusal(
        () => editCurrent(opened),
        'overlap',
        'The prices of “Lidl” from 01 Jan 2025 and from 01 Jan 2026 overlap. These dates cannot be corrected. Delete the tariff and add it again.',
      );
      await deleteTariff(opened);
      expect(await db.charging_plans.filter((plan) => !plan.deleted_at).count()).toBe(0);
    });

    it('refuses adding a version to a tariff that would still overlap elsewhere', async () => {
      // Arrange: Two retired versions of one tariff overlap.
      await db.charging_plans.bulkAdd([
        buildPlan({ id: 'old-1', valid_to: utc('2026-04-01') }),
        buildPlan({ id: 'old-2', valid_from: utc('2026-03-01'), valid_to: utc('2026-05-01') }),
      ]);

      // Act and Assert: The new dates are free, but the tariff itself is still broken.
      await expectRefusal(
        () => addTariff(buildPlan({ id: 'again', valid_from: utc('2026-09-01') })),
        'overlap',
      );
    });

    it('names the occupied period when new prices or a new name collide with a tariff', async () => {
      // Arrange: Another tariff of the provider occupies the start of next year.
      await db.charging_plans.bulkAdd([
        buildPlan(),
        buildPlan({ id: 'plus', name: 'Lidl Plus', valid_from: utc('2027-01-01'), valid_to: utc('2027-04-01') }),
      ]);
      const message = '“Lidl Plus” already has prices from 01 Jan 2027 to 31 Mar 2027. Choose dates outside this period or another name.';

      // Act and Assert: Adding the tariff and renaming into it are refused alike.
      await expectRefusal(() => addTariff(buildPlan({ id: 'new', name: 'lidl plus ' })), 'overlap', message);
      const opened = await openTariff();
      await expectRefusal(() => editCurrent(opened, { name: 'Lidl Plus' }), 'overlap', message);
    });

    it('does not block another tariff of the same provider', async () => {
      // Arrange: One tariff overlaps, its neighbor is fine.
      await db.charging_plans.bulkAdd([
        buildPlan(),
        buildPlan({ id: 'broken-1', name: 'Broken' }),
        buildPlan({ id: 'broken-2', name: 'Broken', valid_from: utc('2026-09-01') }),
      ]);

      // Act: Edit the neighbor.
      await editCurrent(await openTariff());

      // Assert: The edit is stored.
      expect((await db.charging_plans.get('current'))?.ac_price_per_kwh).toBe(39);
    });
  });

  describe('gaps', () => {
    /** Added again in January after having ended in October; the next prices follow in 2027. */
    const seedTariffWithGaps = () => db.charging_plans.bulkAdd([
      buildPlan({ id: 'earlier', valid_from: utc('2025-01-01'), valid_to: utc('2025-10-01') }),
      buildPlan({ valid_to: utc('2026-11-01') }),
      buildPlan({ id: 'later', valid_from: utc('2027-01-01') }),
    ]);

    it('refuses an end date that opens a gap', async () => {
      // Arrange: The current prices are directly followed by the upcoming ones.
      await seedHealthyTariff();
      const opened = await openTariff();

      // Act and Assert: The refusal names the uncovered days and the fix.
      await expectRefusal(
        () => editCurrent(opened, { validTo: utc('2026-08-27') }),
        'gap',
        'This would leave no prices from 27 Aug 2026 to 31 Aug 2026. Set “Valid to” to 31 Aug 2026 or leave it unchanged.',
      );
    });

    it('refuses widening an existing gap but accepts keeping or narrowing it', async () => {
      // Arrange: The tariff was retired and added again, and pauses once more in November.
      await seedTariffWithGaps();

      // Act and Assert: A normal edit works, a shorter pause works, a longer one does not.
      await editCurrent(await openTariff(), { validTo: utc('2026-11-01') });
      await editCurrent(await openTariff(), { validTo: utc('2026-12-01') });
      expect((await db.charging_plans.get('current'))?.valid_to).toEqual(utc('2026-12-01'));
      const opened = await openTariff();
      await expectRefusal(() => editCurrent(opened, { validTo: utc('2026-10-01') }), 'gap');
    });
  });

  it.each(everyChangeButDelete)('refuses %s once the tariff is retired', async (_name, change) => {
    // Arrange: The last prices ended before today.
    await db.charging_plans.bulkAdd([
      buildPlan({ valid_to: utc('2026-06-01'), monthly_base_fee: 499 }),
      buildPlan({ id: 'upcoming', valid_from: utc('2026-06-01'), valid_to: utc('2026-07-01') }),
    ]);
    const opened = await openTariff();

    // Act and Assert: History stays as it is.
    await expectRefusal(
      () => change(opened),
      'retired',
      'This tariff is retired and can no longer be changed. Add it again to use it.',
    );
  });

  it('adds a retired tariff again without touching its history', async () => {
    // Arrange: The tariff ended before today.
    const retired = buildPlan({ valid_to: utc('2026-07-01') });
    await db.charging_plans.add(retired);

    // Act: Add it again after a pause.
    await addTariff(buildPlan({ id: 'again', valid_from: utc('2026-09-01') }));

    // Assert: Both versions are stored, with the pause between them.
    expect(await db.charging_plans.get('current')).toEqual(retired);
    expect(await db.charging_plans.get('again')).toMatchObject({ valid_from: utc('2026-09-01') });
  });

  it('refuses a paid tariff with its conflicts so that the switch can be offered', async () => {
    // Arrange: A tariff with a monthly fee has no end date.
    await db.charging_plans.add(buildPlan({ monthly_base_fee: 499 }));
    const candidate = buildPlan({ id: 'new', name: 'New', valid_from: utc('2026-09-01'), monthly_base_fee: 999 });

    // Act and Assert: The refusal is of the shared type and names tariff, dates and fix.
    await expectRefusal(
      () => addTariff(candidate),
      'paid-overlap',
      '“Lidl” already has a monthly base fee from 01 Jan 2026. Only one tariff per provider can have a monthly base fee at a time. Change the dates or remove one of the fees.',
    );
    await expect(addTariff(candidate)).rejects.toMatchObject({ conflicts: [{ id: 'current' }] });
  });

  it.each<[string, ChangeOpenedTariff]>([
    ['editing current prices', (tariff) => changeTariff({
      kind: 'edit-current', tariff, versionId: 'current', name: tariff.name, validTo: utc('2026-09-01'), ...paidDetails,
    })],
    ['editing upcoming prices', (tariff) => changeTariff({
      kind: 'edit-upcoming', tariff, versionId: 'upcoming', name: tariff.name, ...paidDetails,
    })],
    ['adding a version', (tariff) => changeTariff({
      kind: 'add-version', tariff, validFrom: utc('2026-10-01'), validTo: null, ...paidDetails,
    })],
    ['adding a promotion', (tariff) => changeTariff({
      kind: 'add-promotion', tariff, firstDay: utc('2026-09-10'), lastDay: utc('2026-09-20'), prices: paidDetails.prices,
    })],
  ])('refuses a monthly fee from %s while another tariff has one', async (_name, change) => {
    // Arrange: Another tariff of the provider has a monthly fee throughout.
    await db.charging_plans.bulkAdd([
      buildPlan({ valid_to: utc('2026-09-01') }),
      buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01') }),
      buildPlan({ id: 'paid', name: 'Paid', monthly_base_fee: 499 }),
    ]);
    const opened = await openTariff();

    // Act and Assert: The provider-level rule applies whichever change adds the fee.
    await expectRefusal(() => change(opened), 'paid-overlap');
    await expect(change(opened)).rejects.not.toBeInstanceOf(AddPaidTariffOverlapError);
  });

  it('refuses overwriting a stored version when adding a tariff', async () => {
    // Arrange: One retired version is stored, and one was deleted.
    await db.charging_plans.bulkAdd([
      buildPlan({ valid_to: utc('2026-03-01') }),
      buildPlan({ id: 'deleted', name: 'Gone', deleted_at: utc('2026-02-01') }),
    ]);

    // Act and Assert: Saving either ID again skips what the user opened, so it is refused.
    await expectRefusal(() => addTariff(buildPlan({ ac_price_per_kwh: 1 })), 'changed');
    await expectRefusal(() => addTariff(buildPlan({ id: 'deleted', name: 'Gone' })), 'changed');
  });

  it('refuses unusable dates and missing prices with text for the user', async () => {
    // Arrange: Build tariffs the form lets through.
    const backwards = buildPlan({ valid_to: utc('2025-12-01') });
    const withoutPrices = buildPlan({ ac_price_per_kwh: undefined });

    // Act and Assert: Both are refusals, not internal errors.
    await expectRefusal(() => addTariff(backwards), 'dates', '“Valid to” must not be before “Valid from”.');
    await expectRefusal(() => addTariff(withoutPrices), 'prices', 'Enter at least one price or fee.');
    await expectRefusal(() => addTariff(buildPlan({ session_fee: -1 })), 'prices', 'Session fee must not be negative.');
    await expectRefusal(
      () => addTariff(buildPlan({ ac_price_per_kwh: 45.5 })), 'prices', 'AC price must be a whole number of cents.',
    );
  });

  describe('confirming a paid switch', () => {
    const candidate = buildPlan({
      id: 'new', name: 'Pro', monthly_base_fee: 999, valid_from: utc('2026-07-01'), valid_to: utc('2026-09-01'),
    });

    /** Keep a prior queue entry and obtain consent facts from a real attempted add. */
    async function offer(plan = candidate): Promise<SwitchPaidTariffChange> {
      await addTariff(buildPlan({ id: 'free', name: 'Free' }));
      const before = await storedState();
      const error = await addTariff(plan).catch((failure: unknown) => failure);
      expect(await storedState()).toEqual(before);
      if (!(error instanceof AddPaidTariffOverlapError) || error.decision.kind !== 'eligible') {
        throw new Error('Expected a paid switch offer.');
      }
      const { incumbent, versions } = error.decision;
      return {
        kind: 'switch-paid', incumbentVersionId: incumbent.id, plan: error.candidate,
        tariff: {
          name: incumbent.name, userId: incumbent.user_id, providerId: incumbent.provider_id,
          openedVersions: snapshotTariffVersions(versions),
        },
      };
    }

    it('refuses the wrong version ID even if the opened tariff is unchanged', async () => {
      // Arrange
      await seedHealthyTariff();
      const request = await offer();

      // Act and Assert
      await expectRefusal(() => changeTariff({ ...request, incumbentVersionId: 'upcoming' }), 'changed');
    });

    it('keeps normalized same-name overlaps out of both add and direct switch', async () => {
      // Arrange
      await seedHealthyTariff();
      const request = await offer();
      const plan = { ...candidate, name: '  LIdL ' };

      // Act and Assert
      await expectRefusal(() => addTariff(plan), 'overlap');
      await expectRefusal(() => changeTariff({ ...request, plan }), 'paid-overlap');
    });

    const otherPaid = buildPlan({ id: 'other', name: 'Max', monthly_base_fee: 299 });
    const updateCurrent = (fields: Partial<ChargingPlan>) => db.charging_plans.update('current', fields);
    const addOther = () => db.charging_plans.add(otherPaid);
    const stamp = utc('2026-08-16');

    it.each<[string, () => Promise<unknown>, TariffChangeRefusedError['reason']]>([
      ['the timestamp changes', () => updateCurrent({ updated_at: stamp }), 'changed'],
      ['the start moves', () => updateCurrent({ valid_from: utc('2026-02-01') }), 'changed'],
      ['the end moves', () => updateCurrent({ valid_to: utc('2026-08-31') }), 'changed'],
      ['the tariff moves', () => updateCurrent({ provider_id: 'elsewhere' }), 'changed'],
      ['history grows', () => db.charging_plans.add(buildPlan({
        id: 'old', name: ' LIDL ', valid_from: utc('2025-01-01'), valid_to: utc('2026-01-01'),
      })), 'changed'],
      ['later prices disappear', () => db.charging_plans.delete('upcoming'), 'changed'],
      ['later notes change', () => db.charging_plans.update('upcoming', { notes: 'Edit', updated_at: stamp }), 'changed'],
      ['the fee disappears', () => updateCurrent({ monthly_base_fee: 0 }), 'paid-overlap'],
      ['a different tariff takes over', async () => {
        await updateCurrent({ monthly_base_fee: 0 });
        await addOther();
      }, 'changed'],
      ['history and paid overlaps both change', async () => {
        await updateCurrent({ updated_at: stamp });
        await addOther();
      }, 'changed'],
      ['new free prices would overlap Pro', () => db.charging_plans.add(buildPlan({ id: 'pro', name: ' pro ' })), 'overlap'],
      ['another fee overlaps the shortened version only', () => db.charging_plans.add({
        ...otherPaid, valid_to: candidate.valid_from,
      }), 'paid-overlap'],
    ])('preserves the intervening write when %s', async (_case, intervene, reason) => {
      // Arrange
      await seedHealthyTariff();
      const request = await offer();

      // Act
      await intervene();

      // Assert
      await expectRefusal(() => changeTariff(request), reason);
    });

    it('refuses a second fee that starts only after the approved prices end', async () => {
      // Arrange
      await seedHealthyTariff();
      const request = await offer({ ...candidate, valid_to: null });

      // Act
      await db.charging_plans.add({ ...otherPaid, valid_from: utc('2026-09-01') });

      // Assert
      await expectRefusal(() => changeTariff(request), 'paid-overlap');
    });

    it.each(['missing', 'deleted', 'foreign'])('refuses a now %s provider without touching the queue', async (state) => {
      // Arrange
      await seedHealthyTariff();
      const request = await offer();
      if (state === 'missing') await db.providers.delete('provider-1');
      if (state === 'deleted') await db.providers.update('provider-1', { deleted_at: stamp });
      if (state === 'foreign') await db.providers.update('provider-1', { user_id: 'other' });
      const before = await storedState();

      // Act and Assert
      await expect(changeTariff(request)).rejects.toBeInstanceOf(ProviderReferenceUnavailableError);
      expect(await storedState()).toEqual(before);
    });

    it('keeps empty periods in the snapshot without letting them extend the last day', async () => {
      // Arrange: A stored future version has no active days.
      const tomorrow = utc('2026-08-17');
      const future = utc('2026-12-01');
      await db.charging_plans.bulkAdd([
        buildPlan({ monthly_base_fee: 499, valid_to: tomorrow }),
        buildPlan({ id: 'empty', valid_from: future, valid_to: future }),
      ]);
      const request = await offer();
      expect(request.tariff.openedVersions.map(({ id }) => id)).toEqual(['current', 'empty']);

      // Act
      vi.setSystemTime(tomorrow);

      // Assert: Both a confirmation and a fresh add respect retirement.
      await expectRefusal(() => changeTariff(request), 'retired');
      await expect(addTariff(candidate)).rejects.toMatchObject({
        decision: { kind: 'retired', finalActiveDate: '2026-08-16' },
      });
    });

    it('ignores stored empty periods in both the offer and the resulting prices', async () => {
      // Arrange: One empty period is inside the candidate, another inside the shortened version.
      await db.charging_plans.bulkAdd([
        buildPlan({ monthly_base_fee: 499 }),
        { ...otherPaid, valid_from: stamp, valid_to: stamp },
        buildPlan({ id: 'empty', valid_from: utc('2026-03-01'), valid_to: utc('2026-03-01') }),
      ]);
      const request = await offer();

      // Act
      await changeTariff(request);

      // Assert
      expect((await db.charging_plans.get('current'))?.valid_to).toEqual(candidate.valid_from);
      expect(await db.charging_plans.count()).toBe(5);
    });

    it('refuses prices that retired at UTC midnight without any edit', async () => {
      // Arrange
      await db.charging_plans.add(buildPlan({ monthly_base_fee: 499, valid_to: utc('2026-08-17') }));
      const request = await offer();

      // Act
      vi.setSystemTime(utc('2026-08-17'));

      // Assert
      await expectRefusal(() => changeTariff(request), 'retired');
    });

    it.each<[string, () => Promise<unknown> | void]>([
      ['an identical rewrite', async () => db.charging_plans.bulkPut(await db.charging_plans.toArray())],
      ['an unrelated free tariff', () => db.charging_plans.add({ ...otherPaid, monthly_base_fee: 0 })],
      ['an adjacent fee', () => db.charging_plans.add({ ...otherPaid, valid_from: utc('2026-09-01') })],
      ['a provider rename', () => db.providers.update('provider-1', { name: 'Renamed' })],
      ['a harmless midnight', () => { vi.setSystemTime(utc('2026-08-17')); }],
      ['an edit outside the dates', () => db.charging_plans.update('past', { notes: 'Edited', updated_at: stamp })],
      ['a positive fee change invisible to the snapshot', () => updateCurrent({ monthly_base_fee: 799 })],
    ])('still shortens exactly the approved prices after %s', async (_case, intervene) => {
      // Arrange
      await seedHealthyTariff();
      await db.charging_plans.add({ ...otherPaid, id: 'past', valid_from: utc('2025-01-01'), valid_to: utc('2026-01-01') });
      const request = await offer();
      await intervene();
      const current = await db.charging_plans.get('current');
      const later = await db.charging_plans.get('upcoming');

      // Act
      await changeTariff(request);

      // Assert
      expect(await db.charging_plans.get('current')).toEqual({ ...current, valid_to: candidate.valid_from, updated_at: expect.any(Date) });
      expect(await db.charging_plans.get('upcoming')).toEqual(later);
      expect(await db.sync_outbox.orderBy('id').toArray()).toMatchObject([
        { action: 'INSERT', payload: { id: 'free' } },
        { action: 'UPDATE', payload: { id: 'current', valid_to: candidate.valid_from } },
        { action: 'INSERT', payload: { id: 'new', valid_to: candidate.valid_to } },
      ]);
    });

    it.each(['row', 'queue'])('rolls back both changes if the second %s fails', async (failure) => {
      // Arrange
      await seedHealthyTariff();
      const request = await offer();
      const before = await storedState();
      if (failure === 'row') {
        const put = db.charging_plans.put.bind(db.charging_plans);
        vi.spyOn(db.charging_plans, 'put').mockImplementationOnce(put).mockRejectedValueOnce(new Error('second row'));
      } else {
        const add = db.sync_outbox.add.bind(db.sync_outbox);
        vi.spyOn(db.sync_outbox, 'add').mockImplementationOnce(add).mockRejectedValueOnce(new Error('second queue'));
      }

      // Act and Assert
      await expect(changeTariff(request)).rejects.toThrow(`second ${failure}`);
      expect(await storedState()).toEqual(before);
    });

    it('never restores open-ended prices after a finite replacement or rewrites recorded costs', async () => {
      // Arrange
      await db.charging_plans.add(buildPlan({ monthly_base_fee: 499 }));
      await db.provider_plan_selections.add(selection);
      const session: ChargingSession = {
        id: 'recorded', user_id: 'user-1', provider_id: 'provider-1', provider_name_snapshot: 'Provider',
        session_mode: 'plan', tariff_plan_id: 'current', plan_selection_id: selection.id, price_snapshot: selection.price_snapshot,
        session_timestamp: stamp, charging_type: 'AC', kwh_billed: 10, total_cost: 490, applied_session_fee: 0,
        created_at: stamp, updated_at: stamp,
      };
      await db.sessions.add(session);
      const request = await offer();

      // Act
      await changeTariff(request);

      // Assert
      expect(await db.charging_plans.toArray()).toMatchObject([
        { id: 'current', valid_to: candidate.valid_from }, { id: 'free' }, { id: 'new', valid_to: candidate.valid_to },
      ]);
      expect(await db.sessions.toArray()).toEqual([session]);
      expect(await db.provider_plan_selections.toArray()).toEqual([selection]);
    });

    it('refuses an empty paid interval before offering to end any prices', async () => {
      // Arrange: The inclusive last day entered is the day before the first.
      await seedHealthyTariff();

      // Act and Assert
      await expectRefusal(() => addTariff({ ...candidate, valid_to: candidate.valid_from }), 'dates');
    });

    it.each<[string, Partial<ChargingPlan>]>([
      ['deleted', { deleted_at: stamp }], ['foreign', { user_id: 'other' }], ['without a fee', { monthly_base_fee: 0 }],
      ['invalid date', { valid_from: new Date(NaN) }], ['invalid price', { session_fee: -1 }], ['reused ID', { id: 'free' }],
      ['empty interval', { valid_to: candidate.valid_from }],
    ])('rejects a malformed switch candidate (%s)', async (_case, fields) => {
      // Arrange
      await seedHealthyTariff();
      const request = await offer();
      const before = await storedState();

      // Act and Assert
      await expect(changeTariff({ ...request, plan: { ...candidate, ...fields } })).rejects.toThrow();
      expect(await storedState()).toEqual(before);
    });
  });

  describe('all or nothing', () => {
    it.each(everyWrite)('writes nothing when queueing fails while %s', async (_name, change) => {
      // Arrange: Local rows are written before their queue entry, which then fails.
      await seedHealthyTariff();
      const opened = await openTariff();
      const before = await storedState();
      vi.spyOn(db.sync_outbox, 'add').mockRejectedValueOnce(new Error('outbox failure'));

      // Act and Assert: The error is passed on and the written rows are rolled back.
      await expect(change(opened)).rejects.toThrow('outbox failure');
      expect(await storedState()).toEqual(before);
    });

    it('rolls back earlier versions when a later one cannot be written', async () => {
      // Arrange: Retiring closes the current version, then removes the upcoming one, which fails.
      await seedHealthyTariff();
      const opened = await openTariff();
      const before = await storedState();
      const put = db.charging_plans.put.bind(db.charging_plans);
      vi.spyOn(db.charging_plans, 'put')
        .mockImplementationOnce((plan) => put(plan))
        .mockRejectedValueOnce(new Error('row failure'));

      // Act and Assert: The first version and its queue entry are gone too.
      await expect(retire(opened)).rejects.toThrow('row failure');
      expect(await storedState()).toEqual(before);
    });

    it.each(
      everyWrite.flatMap(([name, change]) => (
        (['missing', 'foreign', 'deleted'] as const).map((state) => [name, state, change] as const)
      )),
    )('refuses %s when the provider is %s', async (_name, state, change) => {
      // Arrange: Another runtime takes the provider away after the tariff was opened.
      await seedHealthyTariff();
      const opened = await openTariff();
      if (state === 'missing') await db.providers.delete('provider-1');
      if (state === 'foreign') await db.providers.update('provider-1', { user_id: 'user-2' });
      if (state === 'deleted') await db.providers.update('provider-1', { deleted_at: utc('2026-08-16') });
      const before = await storedState();

      // Act and Assert: No orphaned version is written or queued.
      await expect(change(opened)).rejects.toBeInstanceOf(ProviderReferenceUnavailableError);
      expect(await storedState()).toEqual(before);
    });
  });

  it.each(everyChange)('leaves recorded sessions and other tariffs unchanged when %s', async (_name, change) => {
    // Arrange: A session was charged at the current prices, and the provider has another tariff.
    await seedHealthyTariff();
    await db.charging_plans.add(buildPlan({ id: 'other', name: 'Other' }));
    await db.sessions.add({
      id: 'session', user_id: 'user-1', session_mode: 'plan', tariff_plan_id: 'current', total_cost: 490,
    } as unknown as ChargingSession);
    const before = await Promise.all([db.sessions.toArray(), db.charging_plans.get('other')]);

    // Act: Change the tariff.
    await change(await openTariff());

    // Assert: Neither the pricing snapshot nor the neighbor moved.
    expect(await Promise.all([db.sessions.toArray(), db.charging_plans.get('other')])).toEqual(before);
  });

  it.each(everyChange)('ignores rows of another user when %s', async (_name, change) => {
    // Arrange: Another user's row has the same provider and name and would overlap.
    await seedHealthyTariff();
    const opened = await openTariff();
    const foreign = buildPlan({ id: 'foreign', user_id: 'user-2', monthly_base_fee: 799 });
    await db.charging_plans.add(foreign);

    // Act: Change the own tariff.
    await change(opened);

    // Assert: The row neither blocks the change nor is part of it.
    expect(await db.charging_plans.get('foreign')).toEqual(foreign);
  });

  it('writes nothing for a version that is not part of the opened tariff', async () => {
    // Arrange: The version ID comes from somewhere else.
    await seedHealthyTariff();
    const tariff = await openTariff();
    const before = await storedState();

    // Act and Assert: The change fails instead of editing another version.
    await expect(changeTariff({ kind: 'edit-upcoming', tariff, versionId: 'gone', name: tariff.name, ...details }))
      .rejects.toThrow('This tariff version no longer exists.');
    expect(await storedState()).toEqual(before);
  });

  it.each(everyChangeButDelete)('keeps plan selections when %s', async (_name, change) => {
    // Arrange: The current prices are selected for the provider.
    await seedHealthyTariff();
    await db.provider_plan_selections.add(selection);

    // Act: Change the tariff.
    await change(await openTariff());

    // Assert: The selection is untouched and nothing about it is queued.
    expect(await db.provider_plan_selections.toArray()).toEqual([selection]);
    expect((await db.sync_outbox.toArray()).every((entry) => entry.table_name === 'charging_plans')).toBe(true);
  });

  it('keeps a session dated in the removed period and its plan selection', async () => {
    // Arrange: A session was already saved at the upcoming prices.
    await seedHealthyTariff();
    const session = {
      id: 'session', user_id: 'user-1', session_mode: 'plan', provider_id: 'provider-1', tariff_plan_id: 'upcoming',
      plan_selection_id: 'selection', session_timestamp: utc('2026-09-10'), total_cost: 490,
    } as unknown as ChargingSession;
    const upcomingSelection = { ...selection, tariff_plan_id: 'upcoming', valid_from: utc('2026-09-01') };
    await db.sessions.add(session);
    await db.provider_plan_selections.add(upcomingSelection);

    // Act: Remove the upcoming prices.
    await removeUpcoming(await openTariff());

    // Assert: Both still point at the removed version, and nothing about them is queued.
    expect(await db.sessions.toArray()).toEqual([session]);
    expect(await db.provider_plan_selections.toArray()).toEqual([upcomingSelection]);
    expect((await db.sync_outbox.toArray()).every((entry) => entry.table_name === 'charging_plans')).toBe(true);
  });
});
