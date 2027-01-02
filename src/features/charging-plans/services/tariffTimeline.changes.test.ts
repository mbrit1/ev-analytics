import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, type ChargingPlan, type Provider, type ProviderPlanSelection } from '../../../infra/db';
import { hydrateChargingPlanDates, normalizeTariffName } from '../model/logicalTariffs';
import type { OpenedTariff } from '../model/tariffChanges';
import { snapshotTariffVersions } from '../model/tariffTimelineRules';
import { changeTariff } from './tariffTimeline';
import 'fake-indexeddb/auto';

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`);
const now = new Date('2026-08-16T12:00:00.000Z');
const today = utc('2026-08-16');

const buildPlan = (overrides: Partial<ChargingPlan> = {}): ChargingPlan => ({
  id: 'current',
  user_id: 'user-1',
  provider_id: 'provider-1',
  name: 'Lidl',
  valid_from: utc('2026-01-01'),
  valid_to: null,
  ac_price_per_kwh: 49,
  dc_price_per_kwh: 59,
  monthly_base_fee: 0,
  session_fee: 0,
  affiliation: 'member',
  notes: 'fixture',
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
  ...overrides,
});

const buildProvider = (overrides: Partial<Provider> = {}): Provider => ({
  id: 'provider-1',
  user_id: 'user-1',
  name: 'Provider',
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
  ...overrides,
});

const prices = { ac_price_per_kwh: 39, monthly_base_fee: 0, session_fee: 0 };
const details = { prices, affiliation: undefined, notes: undefined };

/** Captures the tariff as a form or confirmation does when the user opens it. */
const openTariff = async (name = 'Lidl'): Promise<OpenedTariff> => ({
  userId: 'user-1',
  providerId: 'provider-1',
  name,
  openedVersions: snapshotTariffVersions((await db.charging_plans
    .filter((plan) => normalizeTariffName(plan.name) === normalizeTariffName(name) && !plan.deleted_at)
    .toArray()).map(hydrateChargingPlanDates)),
});

const seedCurrentAndUpcoming = () => db.charging_plans.bulkAdd([
  buildPlan({ valid_to: utc('2026-09-01') }),
  buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01') }),
]);

const timeline = async () => (await db.charging_plans.toArray())
  .sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime())
  .map((plan) => [plan.name, plan.valid_from, plan.valid_to, plan.ac_price_per_kwh]);

/** Queue entries in the order they reach the server. */
const queued = async () => (await db.sync_outbox.orderBy('id').toArray())
  .map((entry) => [entry.table_name, entry.action, entry.payload.id]);

const expectNothingWritten = async (change: () => Promise<void>, message: string): Promise<void> => {
  const before = await db.charging_plans.toArray();

  await expect(change()).rejects.toThrow(message);
  expect(await db.charging_plans.toArray()).toEqual(before);
  expect(await db.sync_outbox.count()).toBe(0);
};

/**
 * What each kind of tariff change writes and which mistakes only it can make.
 * The rules shared by all changes are covered in tariffTimeline.test.ts.
 */
describe('tariff changes', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    await Promise.all([
      db.providers.clear(), db.charging_plans.clear(), db.provider_plan_selections.clear(), db.sync_outbox.clear(),
    ]);
    await db.providers.add(buildProvider());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('can edit and retire prices beside a legacy empty row whose stored name includes spaces', async () => {
    // Arrange: The app groups these names together, but their stored keys differ.
    const empty = buildPlan({ id: 'empty', name: ' Lidl ', monthly_base_fee: 499, valid_to: utc('2026-01-01') });
    await db.charging_plans.add(empty);
    await changeTariff({ kind: 'add', plan: buildPlan({ monthly_base_fee: 999 }) });

    // Act
    await changeTariff({
      kind: 'edit-current', tariff: await openTariff(), versionId: 'current', name: 'Lidl', validTo: null,
      ...details, prices: { ...prices, monthly_base_fee: 999 },
    });
    await changeTariff({ kind: 'retire', tariff: await openTariff(), lastDay: today });

    // Assert
    expect(await db.charging_plans.get('empty')).toEqual(empty);
    expect(await db.charging_plans.get('current')).toMatchObject({ ac_price_per_kwh: 39, valid_to: utc('2026-08-17') });
    expect((await queued()).map(([, action, id]) => [action, id])).toEqual([
      ['INSERT', 'current'], ['UPDATE', 'current'], ['UPDATE', 'current'],
    ]);
  });

  describe('adding a tariff', () => {
    it('stores the trimmed tariff, keeps missing prices unavailable and queues it', async () => {
      // Arrange: Only roaming prices and a monthly fee are known.
      const plan = buildPlan({
        name: '  Plus ', ac_price_per_kwh: undefined, dc_price_per_kwh: undefined,
        roaming_ac_price_per_kwh: 89, monthly_base_fee: 1199,
      });

      // Act: Add it.
      await changeTariff({ kind: 'add', plan });

      // Assert: Row and queue entry agree and are stamped with the time of the change.
      const stored = await db.charging_plans.get('current');
      expect(stored).toEqual({ ...plan, name: 'Plus', created_at: now, updated_at: now });
      expect(await db.sync_outbox.toArray()).toEqual([
        expect.objectContaining({ table_name: 'charging_plans', action: 'INSERT', payload: stored, retry_count: 0 }),
      ]);
    });

    it.each<[string, Partial<ChargingPlan>, Partial<ChargingPlan>]>([
      ['directly follows a version of the same name', { valid_to: utc('2026-09-01') }, { name: ' lidl ', valid_from: utc('2026-09-01') }],
      ['has another name', {}, { name: 'Other' }],
      ['is the only one without a name', {}, { name: '  ' }],
      ['belongs to another provider', {}, { provider_id: 'provider-2' }],
      ['reuses the name of a deleted one', { deleted_at: utc('2026-07-01') }, {}],
      ['has a monthly fee after another one ends', { valid_to: utc('2026-09-01'), monthly_base_fee: 499 }, { name: 'Other', valid_from: utc('2026-09-01'), monthly_base_fee: 999 }],
      ['has a monthly fee and the other one is deleted', { deleted_at: utc('2026-07-01'), monthly_base_fee: 499 }, { name: 'Other', monthly_base_fee: 999 }],
    ])('accepts a tariff that %s', async (_case, stored, added) => {
      // Arrange: One tariff exists.
      await db.providers.add(buildProvider({ id: 'provider-2', name: 'Second' }));
      await db.charging_plans.add(buildPlan(stored));

      // Act: Add the other one.
      await changeTariff({ kind: 'add', plan: buildPlan({ id: 'new', ...added }) });

      // Assert: It is stored.
      expect(await db.charging_plans.get('new')).toBeDefined();
    });

    it('refuses a second tariff without a name', async () => {
      // Arrange: One tariff has no name.
      await db.charging_plans.add(buildPlan({ name: '' }));

      // Act and Assert: They would be the same tariff.
      await expectNothingWritten(
        () => changeTariff({ kind: 'add', plan: buildPlan({ id: 'new', name: '  ' }) }),
        'The tariff without a name already has prices from',
      );
    });

    describe('together with its provider', () => {
      const newProvider = buildProvider({ id: 'provider-new', name: '  EWE Go  ' });
      const plan = buildPlan({ provider_id: 'provider-new' });

      it('rolls back a staged provider and queue entry when the add needs confirmation', async () => {
        // Arrange: Stored prices already reference the staged provider ID.
        const existing = { ...plan, monthly_base_fee: 499 };
        await db.charging_plans.add(existing);
        const candidate = { ...plan, id: 'new', name: 'Pro', valid_from: today, monthly_base_fee: 999 };

        // Act
        const add = changeTariff({ kind: 'add', plan: candidate, newProvider });

        // Assert
        await expect(add).rejects.toMatchObject({
          reason: 'paid-overlap', candidate: { id: 'new' }, conflicts: [existing],
          decision: { kind: 'eligible', incumbent: existing, versions: [existing] },
        });
        expect(await db.providers.get(newProvider.id)).toBeUndefined();
        expect(await db.charging_plans.toArray()).toEqual([existing]);
        expect(await queued()).toEqual([]);
      });

      it('queues the provider before the tariff that refers to it', async () => {
        // Arrange: The user typed a provider that does not exist yet.

        // Act: Add both in one change.
        await changeTariff({ kind: 'add', plan, newProvider });

        // Assert: Both are stored and reach the server in a valid order.
        expect(await db.providers.get('provider-new')).toMatchObject({ name: 'EWE Go' });
        expect(await db.charging_plans.get('current')).toMatchObject({ provider_id: 'provider-new' });
        expect(await queued()).toEqual([['providers', 'INSERT', 'provider-new'], ['charging_plans', 'INSERT', 'current']]);
      });

      it.each<[string, Partial<ChargingPlan>, string]>([
        ['the tariff is refused', { ac_price_per_kwh: undefined, dc_price_per_kwh: undefined }, 'Enter at least one price or fee.'],
        ['the tariff belongs to another user', { user_id: 'user-2' }, 'must belong to the same user'],
        ['the tariff refers to another provider', { provider_id: 'provider-1' }, 'must reference the provider being created'],
      ])('creates neither when %s', async (_case, overrides, message) => {
        // Arrange: The provider itself is valid.

        // Act and Assert: It is not left behind.
        await expectNothingWritten(
          () => changeTariff({ kind: 'add', plan: { ...plan, ...overrides }, newProvider }),
          message,
        );
        expect(await db.providers.count()).toBe(1);
      });
    });
  });

  describe('editing current prices', () => {
    it('refuses prices that have ended since', async () => {
      // Arrange: Open the current prices, then let the upcoming ones begin.
      await seedCurrentAndUpcoming();
      const tariff = await openTariff();
      vi.setSystemTime(utc('2026-09-01'));

      // Act and Assert: Prices of past days stay as they were.
      await expectNothingWritten(
        () => changeTariff({
          kind: 'edit-current', tariff, versionId: 'current', name: 'Lidl', validTo: utc('2026-09-01'), ...details,
        }),
        'These prices have ended. Return to the tariff list and edit the current prices instead.',
      );
    });

    it('edits the version in place and renames the whole tariff', async () => {
      // Arrange: The tariff has current and upcoming prices.
      await seedCurrentAndUpcoming();

      // Act: Change every field, leaving out the DC price.
      await changeTariff({
        kind: 'edit-current', tariff: await openTariff(), versionId: 'current', name: ' Lidl Plus ',
        validTo: utc('2026-09-01'), prices, affiliation: undefined, notes: 'edited',
      });

      // Assert: A left-out price becomes unavailable, and the upcoming prices only get the name.
      expect(await db.charging_plans.get('current')).toEqual(buildPlan({
        name: 'Lidl Plus', valid_to: utc('2026-09-01'), ac_price_per_kwh: 39, dc_price_per_kwh: undefined,
        roaming_ac_price_per_kwh: undefined, roaming_dc_price_per_kwh: undefined,
        affiliation: undefined, notes: 'edited', updated_at: now,
      }));
      expect(await db.charging_plans.get('upcoming')).toEqual(buildPlan({
        id: 'upcoming', name: 'Lidl Plus', valid_from: utc('2026-09-01'), updated_at: now,
      }));
      expect(await queued()).toEqual([['charging_plans', 'UPDATE', 'current'], ['charging_plans', 'UPDATE', 'upcoming']]);
    });

    it('sets, moves and clears the end date when no prices follow', async () => {
      // Arrange: One tariff with a monthly fee, which must not conflict with itself.
      await db.charging_plans.add(buildPlan({ monthly_base_fee: 499 }));

      // Act and Assert: Each end date is stored as submitted.
      for (const validTo of [utc('2027-01-01'), utc('2027-02-01'), null]) {
        await changeTariff({
          kind: 'edit-current', tariff: await openTariff(), versionId: 'current', name: 'Lidl', validTo,
          ...details, prices: { ...prices, monthly_base_fee: 599 },
        });
        expect(await db.charging_plans.get('current')).toMatchObject({ valid_to: validTo, monthly_base_fee: 599 });
      }
    });
  });

  describe('editing upcoming prices', () => {
    it('edits only that version and keeps its name and dates', async () => {
      // Arrange: The tariff has current and upcoming prices.
      await seedCurrentAndUpcoming();
      const current = await db.charging_plans.get('current');

      // Act: Change the upcoming prices.
      await changeTariff({ kind: 'edit-upcoming', tariff: await openTariff(), versionId: 'upcoming', name: 'Lidl', ...details, affiliation: 'vip' });

      // Assert: One row and one queue entry change; notes are cleared.
      expect(await db.charging_plans.get('current')).toEqual(current);
      expect(await db.charging_plans.get('upcoming')).toEqual(buildPlan({
        id: 'upcoming', valid_from: utc('2026-09-01'), ac_price_per_kwh: 39, dc_price_per_kwh: undefined,
        roaming_ac_price_per_kwh: undefined, roaming_dc_price_per_kwh: undefined,
        affiliation: 'vip', notes: undefined, updated_at: now,
      }));
      expect(await queued()).toEqual([['charging_plans', 'UPDATE', 'upcoming']]);
    });

    it('is queued behind the insert of a version that has not synced yet', async () => {
      // Arrange: Add a version while offline.
      await db.charging_plans.add(buildPlan());
      await changeTariff({
        kind: 'add-version', tariff: await openTariff(), validFrom: utc('2026-10-01'), validTo: null, ...details,
      });
      const added = (await db.charging_plans.toArray()).find((plan) => plan.id !== 'current')!;

      // Act: Edit it before anything is uploaded.
      await changeTariff({ kind: 'edit-upcoming', tariff: await openTariff(), versionId: added.id, name: 'Lidl', ...details });

      // Assert: The server sees the version before its update.
      expect((await queued()).filter(([, , id]) => id === added.id).map(([, action]) => action)).toEqual(['INSERT', 'UPDATE']);
    });

    it('refuses prices that have started since', async () => {
      // Arrange: Open the upcoming prices, then let their first day begin.
      await seedCurrentAndUpcoming();
      const tariff = await openTariff();
      vi.setSystemTime(utc('2026-09-01'));

      // Act and Assert: They are current prices now.
      await expectNothingWritten(
        () => changeTariff({ kind: 'edit-upcoming', tariff, versionId: 'upcoming', name: 'Lidl', ...details }),
        'These prices have already started. Return to the tariff list and edit the current prices instead.',
      );
    });

    it.each([
      ['has not started', []],
      ['has only past prices so far', [buildPlan({ id: 'past', valid_to: utc('2026-03-01') })]],
    ])('renames every version from the first upcoming prices when the tariff %s', async (_case, past) => {
      // Arrange: No prices apply today.
      await db.charging_plans.bulkAdd([
        ...past,
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01'), valid_to: utc('2026-10-01') }),
        buildPlan({ id: 'later', valid_from: utc('2026-10-01') }),
      ]);

      // Act: Give the first upcoming prices another name.
      await changeTariff({
        kind: 'edit-upcoming', tariff: await openTariff(), versionId: 'upcoming', name: ' Lidl Plus ', ...details,
      });

      // Assert: All versions keep one name, and only the edited one gets the new price.
      const versions = await timeline();
      expect(versions.map(([name]) => name)).toEqual(versions.map(() => 'Lidl Plus'));
      expect(versions.map(([, , , price]) => price)).toEqual([...past.map(() => 49), 39, 49]);
      expect(await queued()).toEqual(
        [...past.map(({ id }) => id), 'upcoming', 'later'].map((id) => ['charging_plans', 'UPDATE', id]),
      );
    });

    it.each([
      ['the tariff has current prices', 'upcoming', [buildPlan({ valid_to: utc('2026-09-01') })]],
      ['other upcoming prices start first', 'later', []],
    ])('refuses a new name when %s', async (_case, versionId, current) => {
      // Arrange: The opened prices are not the ones that name the tariff.
      await db.charging_plans.bulkAdd([
        ...current,
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01'), valid_to: utc('2026-10-01') }),
        buildPlan({ id: 'later', valid_from: utc('2026-10-01') }),
      ]);
      const tariff = await openTariff();

      // Act and Assert: One version cannot be split from its tariff.
      await expectNothingWritten(
        () => changeTariff({ kind: 'edit-upcoming', tariff, versionId, name: 'Lidl Plus', ...details }),
        'The tariff can only be renamed from its',
      );
    });
  });

  describe('adding a version', () => {
    it('ends the replaced prices where the new ones start', async () => {
      // Arrange: The current prices have no end.
      await db.charging_plans.add(buildPlan());

      // Act: Add prices with an end date, another affiliation and no notes.
      await changeTariff({
        kind: 'add-version', tariff: await openTariff(), validFrom: utc('2026-10-01'),
        validTo: utc('2027-01-01'), ...details, affiliation: 'vip',
      });

      // Assert: The end is queued first, and emptied notes stay empty.
      expect(await timeline()).toEqual([
        ['Lidl', utc('2026-01-01'), utc('2026-10-01'), 49],
        ['Lidl', utc('2026-10-01'), utc('2027-01-01'), 39],
      ]);
      const added = (await db.charging_plans.toArray()).find((plan) => plan.id !== 'current')!;
      expect(added).toMatchObject({ affiliation: 'vip', created_at: now });
      expect(added.notes).toBeUndefined();
      expect(added.dc_price_per_kwh).toBeUndefined();
      expect(await queued()).toEqual([['charging_plans', 'UPDATE', 'current'], ['charging_plans', 'INSERT', added.id]]);
    });

    it('leaves an emptied affiliation empty', async () => {
      // Arrange: The current prices have an affiliation.
      await db.charging_plans.add(buildPlan());

      // Act: Add prices without one.
      await changeTariff({
        kind: 'add-version', tariff: await openTariff(), validFrom: utc('2026-10-01'), validTo: null, ...details, notes: 'new',
      });

      // Assert: It is not taken from the replaced prices.
      const added = (await db.charging_plans.toArray()).find((plan) => plan.id !== 'current')!;
      expect(added.affiliation).toBeUndefined();
      expect(added.notes).toBe('new');
    });

    it('refuses a start date that became today while the form was open', async () => {
      // Arrange: Open the form on the day before the chosen start date.
      await db.charging_plans.add(buildPlan());
      const tariff = await openTariff();
      vi.setSystemTime(utc('2026-08-17'));

      // Act and Assert: The day changed at UTC midnight.
      await expectNothingWritten(
        () => changeTariff({ kind: 'add-version', tariff, validFrom: utc('2026-08-17'), validTo: null, ...details }),
        'New prices must start after today.',
      );
    });

    it.each([
      ['its first day is taken by upcoming prices', '2026-09-01', 'Other prices already start on 01 Sept 2026.'],
      ['upcoming prices start after it', '2026-08-20', 'Other prices already start on 01 Sept 2026.'],
      ['it starts today', '2026-08-16', 'New prices must start after today.'],
      ['it starts in the past', '2025-12-31', 'New prices must start after today.'],
      ['the tariff has ended by then', '2026-12-01', 'This tariff is not active on 01 Dec 2026.'],
    ])('is refused when %s', async (_case, start, message) => {
      // Arrange: The tariff has current and upcoming prices, and ends with November.
      await seedCurrentAndUpcoming();
      await db.charging_plans.update('upcoming', { valid_to: utc('2026-12-01') });
      const tariff = await openTariff();

      // Act and Assert: The refusal names the occupied date or the way on.
      await expectNothingWritten(
        () => changeTariff({ kind: 'add-version', tariff, validFrom: utc(start), validTo: null, ...details }),
        message,
      );
    });
  });

  describe('adding a promotion', () => {
    it('resumes the interrupted prices after the last day', async () => {
      // Arrange: Sync stored the dates of the current prices as text.
      const asText = (date: Date) => date.toISOString() as unknown as Date;
      const { valid_from, created_at, updated_at, ...rest } = buildPlan();
      await db.charging_plans.add({
        ...rest, valid_from: asText(valid_from), created_at: asText(created_at), updated_at: asText(updated_at),
      });

      // Act: Add a promotion for the last days of August.
      await changeTariff({
        kind: 'add-promotion', tariff: await openTariff(), firstDay: utc('2026-08-20'), lastDay: utc('2026-08-31'), prices,
      });

      // Assert: Three adjacent versions, queued so that none overlaps on the server.
      expect(await timeline()).toEqual([
        ['Lidl', utc('2026-01-01'), utc('2026-08-20'), 49],
        ['Lidl', utc('2026-08-20'), utc('2026-09-01'), 39],
        ['Lidl', utc('2026-09-01'), null, 49],
      ]);
      expect((await queued()).map(([, action]) => action)).toEqual(['UPDATE', 'INSERT', 'INSERT']);
    });

    it.each([
      ['it ends before it starts', '2026-08-20', '2026-08-19', 'The promotion must not end before it starts.'],
      ['it starts with the prices it replaces', '2026-01-01', '2026-01-05', 'The promotion must start after 01 Jan 2026'],
      ['other prices start during it', '2026-09-20', '2026-10-05', 'Other prices start on 01 Oct 2026.'],
      ['other prices start right after it', '2026-09-20', '2026-09-30', 'Other prices start on 01 Oct 2026.'],
      ['the prices it replaces end first', '2026-11-20', '2026-11-30', 'The prices it replaces end on 30 Nov 2026.'],
    ])('is refused when %s', async (_case, firstDay, lastDay, message) => {
      // Arrange: Other prices start in October and end with November.
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-10-01') }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-10-01'), valid_to: utc('2026-12-01') }),
      ]);
      const tariff = await openTariff();

      // Act and Assert: The refusal names the date in the way.
      await expectNothingWritten(
        () => changeTariff({ kind: 'add-promotion', tariff, firstDay: utc(firstDay), lastDay: utc(lastDay), prices }),
        message,
      );
    });
  });

  describe('retiring', () => {
    it('ends the tariff after today and cancels upcoming prices', async () => {
      // Arrange: Two versions are still to come.
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-09-01') }),
        buildPlan({ id: 'next', valid_from: utc('2026-09-01'), valid_to: utc('2026-10-01') }),
        buildPlan({ id: 'later', valid_from: utc('2026-10-01') }),
      ]);

      // Act: Confirm with a time of day, which must not reach the stored dates.
      await changeTariff({ kind: 'retire', tariff: await openTariff(), lastDay: new Date('2026-08-16T18:30:00.000Z') });

      // Assert: Today is the last day.
      expect(await db.charging_plans.get('current')).toMatchObject({ valid_to: utc('2026-08-17'), updated_at: now });
      expect((await db.charging_plans.bulkGet(['next', 'later'])).map((plan) => plan?.deleted_at)).toEqual([now, now]);
      expect(await queued()).toEqual([
        ['charging_plans', 'UPDATE', 'current'], ['charging_plans', 'DELETE', 'next'], ['charging_plans', 'DELETE', 'later'],
      ]);
    });

    it('is refused when a new day has started since the confirmation', async () => {
      // Arrange: Open the confirmation just before the upcoming prices start.
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-08-17') }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-08-17') }),
      ]);
      const tariff = await openTariff();
      vi.setSystemTime(utc('2026-08-17'));

      // Act and Assert: Prices that apply by now are not cancelled.
      await expectNothingWritten(
        () => changeTariff({ kind: 'retire', tariff, lastDay: today }),
        'A new day has started since you opened this.',
      );
    });

    it('is refused when the tariff has no prices today', async () => {
      // Arrange: The tariff starts in September.
      await db.charging_plans.add(buildPlan({ valid_from: utc('2026-09-01') }));
      const tariff = await openTariff();

      // Act and Assert: There is nothing to end.
      await expectNothingWritten(
        () => changeTariff({ kind: 'retire', tariff, lastDay: today }),
        'This tariff has no prices today, so it cannot be retired.',
      );
    });

    it.each<[string, Partial<ChargingPlan>, string]>([
      ['an overlap of its own versions', {}, 'In Edit Tariff, set “Valid to” to 31 Jul 2026.'],
      ['an overlap with another monthly base fee', { name: 'Other' }, 'Only one tariff per provider can have a monthly base fee at a time.'],
    ])('is refused when it would keep %s, but deleting works', async (_case, overrides, message) => {
      // Arrange: Both versions have started, so retiring removes neither.
      await db.charging_plans.bulkAdd([
        buildPlan({ monthly_base_fee: 499 }),
        buildPlan({ id: 'overlapping', valid_from: utc('2026-08-01'), monthly_base_fee: 499, ...overrides }),
      ]);
      const tariff = await openTariff();

      // Act and Assert: The tariff stays as it is until it is deleted.
      await expectNothingWritten(() => changeTariff({ kind: 'retire', tariff, lastDay: today }), message);
      await changeTariff({ kind: 'delete', tariff });
      expect((await db.charging_plans.get('current'))?.deleted_at).toEqual(now);
    });
  });

  describe('removing upcoming prices', () => {
    const remove = async (versionId: string) => changeTariff({
      kind: 'remove-upcoming', tariff: await openTariff(), versionId,
    });

    it.each<[string, string | null, string[]]>([
      ['the last version', null, []],
      ['a middle version', '2026-10-01', ['later']],
    ])('continues the earlier prices up to the end of %s', async (_case, end, laterIds) => {
      // Arrange: Upcoming prices directly follow the current ones.
      const validTo = end ? utc(end) : null;
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-09-01') }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01'), valid_to: validTo, ac_price_per_kwh: 29 }),
        ...laterIds.map((id) => buildPlan({ id, valid_from: utc('2026-10-01'), ac_price_per_kwh: 55 })),
      ]);
      const later = await db.charging_plans.bulkGet(laterIds);

      // Act: Remove them.
      await remove('upcoming');

      // Assert: The deletion is queued first, because the server refuses overlapping versions.
      expect(await db.charging_plans.get('current')).toEqual(buildPlan({ valid_to: validTo, updated_at: now }));
      expect(await db.charging_plans.get('upcoming')).toMatchObject({ ac_price_per_kwh: 29, deleted_at: now, updated_at: now });
      expect(await db.charging_plans.bulkGet(laterIds)).toEqual(later);
      expect(await queued()).toEqual([['charging_plans', 'DELETE', 'upcoming'], ['charging_plans', 'UPDATE', 'current']]);
    });

    it.each<[string, Partial<ChargingPlan>[]]>([
      ['start after a gap', [{ id: 'current', valid_to: utc('2026-08-25') }]],
      ['lie between a gap and later prices', [{ id: 'current', valid_to: utc('2026-08-25') }, { id: 'later', valid_from: utc('2026-10-01') }]],
      ['lie between a gap and a later gap', [{ id: 'current', valid_to: utc('2026-08-25') }, { id: 'later', valid_from: utc('2026-11-01') }]],
      ['follow prices that have already ended', [{ id: 'current', valid_to: utc('2026-06-01') }]],
      ['are the first of a tariff that has not started', [{ id: 'later', valid_from: utc('2026-10-01') }]],
    ])('removes only the prices themselves when they %s', async (_case, others) => {
      // Arrange: No other version ends where the removed one starts.
      await db.charging_plans.bulkAdd([
        ...others.map((overrides) => buildPlan(overrides)),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01'), valid_to: utc('2026-10-01') }),
      ]);

      // Act: Remove the upcoming prices.
      await remove('upcoming');

      // Assert: The other versions keep their dates, even if that widens a gap.
      const remaining = (await db.charging_plans.toArray()).filter((plan) => !plan.deleted_at);
      expect(remaining).toHaveLength(others.length);
      expect(remaining).toEqual(expect.arrayContaining(others.map((overrides) => buildPlan(overrides))));
      expect(await queued()).toEqual([['charging_plans', 'DELETE', 'upcoming']]);
    });

    it.each<[string, string | null, string | null, string | null, string | null]>([
      ['where directly following ones start', null, '2026-10-01', '2026-10-01', '2026-10-01'],
      ['where later ones start after a gap', null, '2026-10-01', '2026-11-01', '2026-11-01'],
      ['where later ones start that the removed ones overlapped', '2026-09-01', null, '2026-10-01', '2026-10-01'],
      ['never when nothing follows', null, '2026-10-01', null, null],
      ['no earlier than before', '2026-11-01', '2026-10-01', null, '2026-11-01'],
    ])('ends earlier prices of overlapping versions %s', async (_case, currentEnd, removedEnd, laterStart, expected) => {
      // Arrange: Another device has left versions that overlap.
      const toDate = (day: string | null) => (day ? utc(day) : null);
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: toDate(currentEnd) }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01'), valid_to: toDate(removedEnd) }),
        ...(laterStart ? [buildPlan({ id: 'later', valid_from: utc(laterStart) })] : []),
      ]);

      // Act: Remove the upcoming prices.
      await remove('upcoming');

      // Assert: No day loses its prices, and no overlap is left.
      expect((await db.charging_plans.get('current'))?.valid_to).toEqual(toDate(expected));
    });

    it('refuses prices that have started since', async () => {
      // Arrange: Open the confirmation, then let the prices begin.
      await seedCurrentAndUpcoming();
      const tariff = await openTariff();
      vi.setSystemTime(utc('2026-09-01'));

      // Act and Assert: Prices that apply by now stay.
      await expectNothingWritten(
        () => changeTariff({ kind: 'remove-upcoming', tariff, versionId: 'upcoming' }),
        'These prices have already started, so they can no longer be removed.',
      );
    });

    it('refuses the only version of a tariff', async () => {
      // Arrange: The tariff starts in September.
      await db.charging_plans.add(buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01') }));

      // Act and Assert: Removing it would delete the tariff.
      await expectNothingWritten(() => remove('upcoming'), 'These are the only prices of this tariff. Delete the tariff instead.');
    });

    it('refuses continuing prices with a monthly fee into those of another tariff', async () => {
      // Arrange: The upcoming prices drop the fee, and another tariff charges one from October.
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-09-01'), monthly_base_fee: 499 }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01') }),
        buildPlan({ id: 'other', name: 'Other', valid_from: utc('2026-10-01'), monthly_base_fee: 999 }),
      ]);

      // Act and Assert: The advice fits removing, which has no dates to change.
      await expectNothingWritten(
        () => remove('upcoming'),
        'The earlier prices have a monthly base fee and would continue, but “Other” already has a monthly base fee from 01 Oct 2026. '
        + 'Only one tariff per provider can have a monthly base fee at a time. '
        + 'Edit these upcoming prices, or change that tariff first.',
      );
    });

    it('ignores the monthly fee of another tariff when no earlier prices continue', async () => {
      // Arrange: The earlier prices ended in August, before the other tariff charges its fee.
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-08-25'), monthly_base_fee: 499 }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01') }),
        buildPlan({ id: 'other', name: 'Other', valid_from: utc('2026-10-01'), monthly_base_fee: 999 }),
      ]);

      // Act: Remove the upcoming prices.
      await remove('upcoming');

      // Assert: They are gone.
      expect((await db.charging_plans.get('upcoming'))?.deleted_at).toEqual(now);
    });
  });

  describe('switching to another paid tariff', () => {
    const replacement = buildPlan({ id: 'new', name: ' New ', valid_from: utc('2026-09-01'), monthly_base_fee: 999 });

    it('ends the opened tariff where the replacement starts', async () => {
      // Arrange: One tariff has a monthly fee, another has none.
      await db.charging_plans.bulkAdd([buildPlan({ monthly_base_fee: 499 }), buildPlan({ id: 'free', name: 'Free' })]);

      // Act: Switch in September.
      await changeTariff({ kind: 'switch-paid', incumbentVersionId: 'current', tariff: await openTariff(), plan: replacement });

      // Assert: The end is queued before the replacement, so the fees never overlap on the server.
      expect(await db.charging_plans.get('current')).toMatchObject({ valid_to: utc('2026-09-01') });
      expect(await db.charging_plans.get('new')).toMatchObject({ name: 'New', valid_from: utc('2026-09-01') });
      expect(await queued()).toEqual([['charging_plans', 'UPDATE', 'current'], ['charging_plans', 'INSERT', 'new']]);
    });

    const oneEarlier = 'Switching needs exactly one earlier tariff with a monthly base fee.';

    it.each<[string, Partial<ChargingPlan>, Partial<ChargingPlan>, string]>([
      ['a third tariff has a monthly base fee', { monthly_base_fee: 799 }, {}, oneEarlier],
      ['the opened tariff does not start earlier', {}, { valid_from: utc('2026-01-01') }, oneEarlier],
      ['the replacement ends before it starts', {}, { valid_to: utc('2026-08-01') }, '“Valid to” must not be before “Valid from”.'],
      ['the replacement has no monthly base fee', {}, { monthly_base_fee: 0 }, 'requires a replacement with a monthly base fee'],
      ['the replacement belongs to another provider', {}, { provider_id: 'provider-2' }, 'must stay with one user and provider'],
    ])('is refused when %s', async (_case, other, overrides, message) => {
      // Arrange: One tariff has a monthly fee, another may have one.
      await db.charging_plans.bulkAdd([
        buildPlan({ monthly_base_fee: 499 }),
        buildPlan({ id: 'other', name: 'Other', ...other }),
      ]);
      const tariff = await openTariff();

      // Act and Assert: The opened tariff keeps its end date.
      await expectNothingWritten(
        () => changeTariff({ kind: 'switch-paid', incumbentVersionId: 'current', tariff, plan: { ...replacement, ...overrides } }),
        message,
      );
    });

    it('is refused when the only monthly fee belongs to a tariff that was not opened', async () => {
      // Arrange: The opened tariff is free.
      await db.charging_plans.bulkAdd([buildPlan(), buildPlan({ id: 'paid', name: 'Paid', monthly_base_fee: 499 })]);
      const tariff = await openTariff();

      // Act and Assert: A tariff the user did not confirm is never ended.
      await expectNothingWritten(
        () => changeTariff({ kind: 'switch-paid', incumbentVersionId: 'current', tariff, plan: replacement }),
        'The prices to end have changed',
      );
    });
  });

  describe('deleting', () => {
    it('deletes every version and first the selections that point at them', async () => {
      // Arrange: One version is selected, and one has no prices, which no other change accepts.
      const selection: ProviderPlanSelection = {
        id: 'selection', user_id: 'user-1', provider_id: 'provider-1', tariff_plan_id: 'current',
        valid_from: utc('2026-01-01'), valid_to: null, price_snapshot: { label: 'Lidl', kWhPrice: 49 },
        created_at: utc('2026-01-01'), updated_at: utc('2026-01-01'),
      };
      await db.charging_plans.bulkAdd([
        buildPlan({ valid_to: utc('2026-09-01') }),
        buildPlan({ id: 'upcoming', valid_from: utc('2026-09-01'), ac_price_per_kwh: undefined, dc_price_per_kwh: undefined }),
      ]);
      await db.provider_plan_selections.add(selection);

      // Act: Delete the tariff.
      await changeTariff({ kind: 'delete', tariff: await openTariff() });

      // Assert: All rows carry the same deletion time.
      const deleted = { deleted_at: now, updated_at: now };
      expect(await db.provider_plan_selections.get('selection')).toEqual({ ...selection, ...deleted });
      expect(await db.charging_plans.toArray()).toEqual([expect.objectContaining(deleted), expect.objectContaining(deleted)]);
      expect(await queued()).toEqual([
        ['provider_plan_selections', 'DELETE', 'selection'],
        ['charging_plans', 'DELETE', 'current'],
        ['charging_plans', 'DELETE', 'upcoming'],
      ]);
    });

    it('works next to a tariff with an unreadable date', async () => {
      // Arrange: Another tariff of the provider is corrupt.
      await db.charging_plans.bulkAdd([
        buildPlan(), buildPlan({ id: 'corrupt', name: 'Other', valid_from: 'not a date' as unknown as Date }),
      ]);

      // Act: Delete only the healthy tariff.
      await changeTariff({ kind: 'delete', tariff: await openTariff() });

      // Assert: The corrupt row is neither read nor changed.
      expect((await db.charging_plans.get('current'))?.deleted_at).toEqual(now);
      expect((await db.charging_plans.get('corrupt'))?.deleted_at).toBeUndefined();
    });

    it('does nothing when the tariff is already gone', async () => {
      // Arrange: Tariff and provider were removed elsewhere.
      await db.providers.clear();

      // Act: Delete the tariff.
      await changeTariff({ kind: 'delete', tariff: await openTariff() });

      // Assert: Nothing is queued.
      expect(await db.sync_outbox.count()).toBe(0);
    });
  });
});
