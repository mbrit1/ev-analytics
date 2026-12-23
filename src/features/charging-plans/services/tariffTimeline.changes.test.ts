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
      await changeTariff({ kind: 'edit-upcoming', tariff: await openTariff(), versionId: 'upcoming', ...details, affiliation: 'vip' });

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
        kind: 'add-version', tariff: await openTariff(), name: 'Lidl', validFrom: utc('2026-10-01'), validTo: null, ...details,
      });
      const added = (await db.charging_plans.toArray()).find((plan) => plan.id !== 'current')!;

      // Act: Edit it before anything is uploaded.
      await changeTariff({ kind: 'edit-upcoming', tariff: await openTariff(), versionId: added.id, ...details });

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
        () => changeTariff({ kind: 'edit-upcoming', tariff, versionId: 'upcoming', ...details }),
        'This tariff has already started.',
      );
    });
  });

  describe('adding a version', () => {
    it('ends the replaced prices where the new ones start', async () => {
      // Arrange: The current prices have no end.
      await db.charging_plans.add(buildPlan());

      // Act: Continue under another name with an end date.
      await changeTariff({
        kind: 'add-version', tariff: await openTariff(), name: ' Lidl Plus ', validFrom: utc('2026-10-01'),
        validTo: utc('2027-01-01'), ...details, affiliation: 'vip',
      });

      // Assert: The end is queued first, and missing notes are taken over.
      expect(await timeline()).toEqual([
        ['Lidl', utc('2026-01-01'), utc('2026-10-01'), 49],
        ['Lidl Plus', utc('2026-10-01'), utc('2027-01-01'), 39],
      ]);
      const added = (await db.charging_plans.toArray()).find((plan) => plan.id !== 'current')!;
      expect(added).toMatchObject({ affiliation: 'vip', notes: 'fixture', created_at: now });
      expect(added.dc_price_per_kwh).toBeUndefined();
      expect(await queued()).toEqual([['charging_plans', 'UPDATE', 'current'], ['charging_plans', 'INSERT', added.id]]);
    });

    it.each([
      ['its first day is taken by upcoming prices', '2026-09-01', '“Edit scheduled tariff”'],
      ['upcoming prices start after it', '2026-08-20', 'A tariff update is already scheduled for'],
      ['its first day is taken by current prices', '2026-01-01', 'A tariff version already starts on 01 Jan 2026.'],
      ['the tariff is not active then', '2025-12-31', 'This tariff is not active on 31 Dec 2025.'],
    ])('is refused when %s', async (_case, start, message) => {
      // Arrange: The tariff has current and upcoming prices.
      await seedCurrentAndUpcoming();
      const tariff = await openTariff();

      // Act and Assert: The refusal names the occupied date or the way on.
      await expectNothingWritten(
        () => changeTariff({ kind: 'add-version', tariff, name: 'Lidl', validFrom: utc(start), validTo: null, ...details }),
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
      ['an overlap with another monthly fee', { name: 'Other' }, 'Only one tariff per provider can have a monthly fee at a time.'],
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

  describe('switching to another paid tariff', () => {
    const replacement = buildPlan({ id: 'new', name: ' New ', valid_from: utc('2026-09-01'), monthly_base_fee: 999 });

    it('ends the opened tariff where the replacement starts', async () => {
      // Arrange: One tariff has a monthly fee, another has none.
      await db.charging_plans.bulkAdd([buildPlan({ monthly_base_fee: 499 }), buildPlan({ id: 'free', name: 'Free' })]);

      // Act: Switch in September.
      await changeTariff({ kind: 'switch-paid', tariff: await openTariff(), plan: replacement });

      // Assert: The end is queued before the replacement, so the fees never overlap on the server.
      expect(await db.charging_plans.get('current')).toMatchObject({ valid_to: utc('2026-09-01') });
      expect(await db.charging_plans.get('new')).toMatchObject({ name: 'New', valid_from: utc('2026-09-01') });
      expect(await queued()).toEqual([['charging_plans', 'UPDATE', 'current'], ['charging_plans', 'INSERT', 'new']]);
    });

    const oneEarlier = 'Switching needs exactly one earlier tariff with a monthly fee.';

    it.each<[string, Partial<ChargingPlan>, Partial<ChargingPlan>, string]>([
      ['a third tariff has a monthly fee', { monthly_base_fee: 799 }, {}, oneEarlier],
      ['the opened tariff does not start earlier', {}, { valid_from: utc('2026-01-01') }, oneEarlier],
      ['the replacement ends before it starts', {}, { valid_to: utc('2026-08-01') }, '“Valid to” must not be before “Valid from”.'],
      ['the replacement has no monthly fee', {}, { monthly_base_fee: 0 }, 'requires a replacement with a monthly fee'],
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
        () => changeTariff({ kind: 'switch-paid', tariff, plan: { ...replacement, ...overrides } }),
        message,
      );
    });

    it('is refused when the only monthly fee belongs to a tariff that was not opened', async () => {
      // Arrange: The opened tariff is free.
      await db.charging_plans.bulkAdd([buildPlan(), buildPlan({ id: 'paid', name: 'Paid', monthly_base_fee: 499 })]);
      const tariff = await openTariff();

      // Act and Assert: A tariff the user did not confirm is never ended.
      await expectNothingWritten(() => changeTariff({ kind: 'switch-paid', tariff, plan: replacement }), oneEarlier);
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
