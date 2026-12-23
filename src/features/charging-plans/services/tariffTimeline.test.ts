import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, type ChargingPlan } from '../../../infra/db';
import { formatLongDisplayDate } from '../model/logicalTariffs';
import { TariffChangeRefusedError } from '../model/tariffChangeRefusal';
import { snapshotTariffVersions } from '../model/tariffTimelineRules';
import {
  createSuccessorTariffVersion,
  deleteLogicalTariff,
  retireLogicalTariff,
  saveChargingPlan,
  scheduleTemporaryPromotion,
  switchActivePaidTariff,
  updateCurrentTariffVersion,
  updateScheduledTariffVersion,
  type OpenedTariffInput,
} from './planService';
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

const prices = { ac_price_per_kwh: 39, monthly_base_fee: 0, session_fee: 0 };

/** Captures the tariff as a form or confirmation does when the user opens it. */
const openTariff = async (name = 'Lidl'): Promise<OpenedTariffInput> => ({
  userId: 'user-1',
  providerId: 'provider-1',
  name,
  openedVersions: snapshotTariffVersions(
    await db.charging_plans.filter((plan) => plan.name === name && !plan.deleted_at).toArray(),
  ),
});

const editCurrent = (opened: OpenedTariffInput, overrides: { validTo?: Date | null; nextName?: string } = {}) => (
  updateCurrentTariffVersion({
    ...opened, currentVersionId: 'current', validFrom: utc('2026-01-01'), nextName: opened.name, prices, ...overrides,
  })
);
const editUpcoming = (opened: OpenedTariffInput) => (
  updateScheduledTariffVersion({ ...opened, versionId: 'upcoming', prices })
);
const addUpcoming = (opened: OpenedTariffInput) => (
  createSuccessorTariffVersion({ ...opened, nextName: opened.name, effectiveFrom: utc('2026-10-01'), prices })
);
const addPromotion = (opened: OpenedTariffInput) => scheduleTemporaryPromotion({
  ...opened, promoStart: utc('2026-09-10'), promoEndInclusive: utc('2026-09-20'), prices,
});
const retire = (opened: OpenedTariffInput) => retireLogicalTariff({ ...opened, retirementDate: utc('2026-08-16') });
const switchAway = ({ openedVersions }: OpenedTariffInput) => switchActivePaidTariff({
  candidate: buildPlan({
    id: 'candidate', name: 'New', valid_from: utc('2026-08-20'), valid_to: utc('2026-09-01'), monthly_base_fee: 999,
  }),
  incumbent: { id: 'current', name: 'Lidl' },
  openedVersions,
});

const everyChange: [string, (opened: OpenedTariffInput) => Promise<void>][] = [
  ['editing current prices', editCurrent],
  ['editing upcoming prices', editUpcoming],
  ['adding upcoming prices', addUpcoming],
  ['adding a promotion', addPromotion],
  ['retiring', retire],
  ['switching to another paid tariff', switchAway],
  ['deleting', deleteLogicalTariff],
];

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
  db.charging_plans.toArray(), db.provider_plan_selections.toArray(), db.sync_outbox.toArray(),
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
      db.providers.clear(), db.charging_plans.clear(), db.provider_plan_selections.clear(), db.sync_outbox.clear(),
    ]);
    await db.providers.add({
      id: 'provider-1', user_id: 'user-1', name: 'Provider', created_at: utc('2026-01-01'), updated_at: utc('2026-01-01'),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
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
      ['adding upcoming prices', addUpcoming],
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
        () => editCurrent(opened, { nextName: 'New' }),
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
      await deleteLogicalTariff(opened);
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
        () => saveChargingPlan(buildPlan({ id: 'again', valid_from: utc('2026-09-01') })),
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
      await expectRefusal(() => saveChargingPlan(buildPlan({ id: 'new', name: 'lidl plus ' })), 'overlap', message);
      const opened = await openTariff();
      await expectRefusal(() => editCurrent(opened, { nextName: 'Lidl Plus' }), 'overlap', message);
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

  it('refuses a paid tariff with its conflicts so that the switch can be offered', async () => {
    // Arrange: A tariff with a monthly fee has no end date.
    await db.charging_plans.add(buildPlan({ monthly_base_fee: 499 }));
    const candidate = buildPlan({ id: 'new', name: 'New', valid_from: utc('2026-09-01'), monthly_base_fee: 999 });

    // Act and Assert: The refusal is of the shared type and names tariff, dates and fix.
    await expectRefusal(
      () => saveChargingPlan(candidate),
      'paid-overlap',
      '“Lidl” already has a monthly fee from 01 Jan 2026. Only one tariff per provider can have a monthly fee at a time. Change the dates or remove one of the fees.',
    );
    await expect(saveChargingPlan(candidate)).rejects.toMatchObject({ conflicts: [{ id: 'current' }] });
  });

  it('refuses overwriting a stored version through the create path', async () => {
    // Arrange: One retired version is stored, and one was deleted.
    await db.charging_plans.bulkAdd([
      buildPlan({ valid_to: utc('2026-03-01') }),
      buildPlan({ id: 'deleted', name: 'Gone', deleted_at: utc('2026-02-01') }),
    ]);

    // Act and Assert: Saving either ID again skips what the user opened, so it is refused.
    await expectRefusal(() => saveChargingPlan(buildPlan({ ac_price_per_kwh: 1 })), 'changed');
    await expectRefusal(() => saveChargingPlan(buildPlan({ id: 'deleted', name: 'Gone' })), 'changed');
  });

  it('refuses unusable dates and missing prices with text for the user', async () => {
    // Arrange: Build tariffs the form lets through.
    const backwards = buildPlan({ valid_to: utc('2025-12-01') });
    const withoutPrices = buildPlan({ ac_price_per_kwh: undefined });

    // Act and Assert: Both are refusals, not internal errors.
    await expectRefusal(() => saveChargingPlan(backwards), 'dates', '“Valid to” must not be before “Valid from”.');
    await expectRefusal(() => saveChargingPlan(withoutPrices), 'prices', 'Enter at least one price or fee.');
  });
});
