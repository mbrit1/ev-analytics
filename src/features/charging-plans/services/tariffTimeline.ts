import {
  createSyncOutboxEntry,
  db,
  type ChargingPlan,
  type Provider,
  type ProviderPlanSelection,
} from '../../../infra/db';
import { AddPaidTariffOverlapError, evaluatePaidTariffSwitch, hasPricePeriod } from '../model/paidTariffSwitch';
import { assertNoPaidTariffOverlap } from '../model/chargingPlanInvariants';
import { hydrateChargingPlanDates, normalizeTariffName, sortPlansByStartDate, startOfUtcDay } from '../model/logicalTariffs';
import {
  buildTariffWrites,
  preparePaidSwitch,
  type DeleteTariffChange,
  type OpenedTariff,
  type TariffChange,
  type TariffVersionWrite,
} from '../model/tariffChanges';
import {
  assertNoNewGap,
  assertNoOverlap,
  assertNotRetired,
  assertUnchangedSinceOpened,
  assertValidInterval,
  assertValidVersion,
  buildChangedSinceOpenedError,
} from '../model/tariffTimelineRules';
import { assertOwnedProviderReference, saveProvider } from './providerService';

/*
 * Every change the user makes to their tariffs is checked and written here; sync
 * and provider conflict recovery write rows themselves. The rules look at the
 * timeline a change would result in, so an operation cannot forget one. Rows and
 * their queue entries are read and saved in one transaction, so a refused or
 * failed change leaves nothing behind.
 */

/**
 * Dates are converted only for the rows that are asked for, so an unreadable row
 * elsewhere at the provider does not block a change that never reads it.
 */
interface StoredTariffs {
  providerVersions: () => ChargingPlan[];
  versionsOf: (name: string) => ChargingPlan[];
}

async function loadStoredTariffs({ userId, providerId }: Pick<OpenedTariff, 'userId' | 'providerId'>): Promise<StoredTariffs> {
  const rows = await db.charging_plans
    .where('provider_id')
    .equals(providerId)
    .filter((plan) => plan.user_id === userId && !plan.deleted_at)
    .toArray();

  return {
    providerVersions: () => rows.map(hydrateChargingPlanDates),
    versionsOf: (name) => sortPlansByStartDate(rows
      .filter((plan) => normalizeTariffName(plan.name) === normalizeTariffName(name))
      .map(hydrateChargingPlanDates)),
  };
}

/** Checks the timelines that saving `writes` would result in. */
function assertResultingTimelines(
  writes: readonly TariffVersionWrite[],
  opened: { versions: readonly ChargingPlan[]; name: string } | null,
  { versionsOf }: StoredTariffs,
  now: Date,
  allowsGap: boolean,
): void {
  const written = writes.map(({ plan }) => plan);
  const writtenIds = new Set(written.map((plan) => plan.id));
  const applyTo = (versions: readonly ChargingPlan[], added: readonly ChargingPlan[]): ChargingPlan[] => [
    ...versions.filter((version) => !writtenIds.has(version.id)),
    ...added.filter((plan) => !plan.deleted_at),
  ];
  const touchedNames = new Set([...(opened ? [opened.name] : []), ...written.map((plan) => plan.name)].map(normalizeTariffName));

  for (const name of touchedNames) {
    const stored = versionsOf(name);

    assertNoOverlap({
      stored,
      resulting: applyTo(stored, written.filter((plan) => normalizeTariffName(plan.name) === name)),
      opened: opened?.versions ?? [],
      now,
    });
  }

  if (opened && !allowsGap) {
    assertNoNewGap(opened.versions, applyTo(opened.versions, written));
  }
}

async function assertInsertsAreNew(writes: readonly TariffVersionWrite[]): Promise<void> {
  const insertedIds = writes.filter(({ action }) => action === 'INSERT').map(({ plan }) => plan.id);
  const existing = await db.charging_plans.bulkGet(insertedIds);

  if (existing.some((plan) => plan != null)) {
    throw buildChangedSinceOpenedError();
  }
}

async function writeVersion({ action, plan }: TariffVersionWrite, now: Date): Promise<void> {
  await db.charging_plans.put(plan);
  await db.sync_outbox.add(createSyncOutboxEntry('charging_plans', action, plan, now));
}

async function deleteSelection(selection: ProviderPlanSelection, now: Date): Promise<void> {
  const deletedSelection = { ...selection, deleted_at: now, updated_at: now };

  await db.provider_plan_selections.put(deletedSelection);
  await db.sync_outbox.add(createSyncOutboxEntry(
    'provider_plan_selections',
    'DELETE',
    deletedSelection,
    now,
  ));
}

function assertNewProviderOwnsTariff(newProvider: Provider, plan: ChargingPlan): void {
  if (newProvider.user_id !== plan.user_id) {
    throw new Error('Provider and tariff must belong to the same user');
  }

  if (newProvider.id !== plan.provider_id) {
    throw new Error('Tariff must reference the provider being created');
  }
}

async function saveChange(request: Exclude<TariffChange, DeleteTariffChange>): Promise<void> {
  const change = request.kind === 'switch-paid' ? preparePaidSwitch(request) : request;
  const { scope, opened, newProvider } = change.kind === 'add'
    ? {
      scope: { userId: change.plan.user_id, providerId: change.plan.provider_id },
      opened: null,
      newProvider: change.newProvider,
    }
    : { scope: change.tariff, opened: change.tariff, newProvider: undefined };

  if (change.kind === 'add' && newProvider) {
    assertNewProviderOwnsTariff(newProvider, change.plan);
  }

  await db.transaction('rw', db.providers, db.charging_plans, db.sync_outbox, async () => {
    if (newProvider) {
      await saveProvider(newProvider);
    }

    await assertOwnedProviderReference(scope.userId, scope.providerId);
    const now = new Date();
    const today = startOfUtcDay(now);
    const stored = await loadStoredTariffs(scope);
    const versions = opened ? stored.versionsOf(opened.name) : [];

    if (opened) {
      assertUnchangedSinceOpened(versions, opened.openedVersions);
      if (change.kind === 'switch-paid') assertNotRetired(versions.filter(hasPricePeriod), today);
      else assertNotRetired(versions, now);
    }

    const writes = buildTariffWrites(change, { now, today, versions, providerVersions: stored.providerVersions });

    writes.forEach(({ plan }) => assertValidVersion(plan));
    await assertInsertsAreNew(writes);
    // A switch ends the opened tariff on purpose, and removed prices leave their days empty
    // when no earlier ones continue, so both may leave a gap there.
    const allowsGap = change.kind === 'switch-paid' || change.kind === 'remove-upcoming';
    // Compare every opened row above, but only actual price periods can overlap.
    const paidAdd = change.kind === 'add' && change.plan.monthly_base_fee > 0;
    const timelines: StoredTariffs = paidAdd || change.kind === 'switch-paid' ? {
      versionsOf: (name) => stored.versionsOf(name).filter(hasPricePeriod),
      providerVersions: () => stored.providerVersions().filter(hasPricePeriod),
    } : stored;
    assertResultingTimelines(writes, opened && { name: opened.name, versions }, timelines, now, allowsGap);

    if (change.kind === 'add') {
      const candidate = writes[0].plan;
      const decision = evaluatePaidTariffSwitch(candidate, stored.providerVersions(), today);
      if (decision.kind !== 'none') throw new AddPaidTariffOverlapError(candidate, decision);
    } else {
      assertNoPaidTariffOverlap(writes.map(({ plan }) => plan), timelines.providerVersions());
    }

    for (const write of writes) {
      await writeVersion(write, now);
    }
  });
}

/**
 * Soft-deletes every version of one tariff and the plan selections that point at
 * them. Overlaps and prices are not checked, so a broken tariff can be removed.
 * Deleting a tariff that no longer exists does nothing.
 */
async function deleteTariff(tariff: OpenedTariff): Promise<void> {
  await db.transaction('rw', db.providers, db.charging_plans, db.provider_plan_selections, db.sync_outbox, async () => {
    const now = new Date();
    const versions = (await loadStoredTariffs(tariff)).versionsOf(tariff.name);

    if (versions.length === 0) {
      return;
    }

    await assertOwnedProviderReference(tariff.userId, tariff.providerId);
    assertUnchangedSinceOpened(versions, tariff.openedVersions);

    const linkedSelections = await db.provider_plan_selections
      .where('tariff_plan_id')
      .anyOf(versions.map((version) => version.id))
      .filter((selection) => selection.user_id === tariff.userId && !selection.deleted_at)
      .toArray();

    for (const selection of linkedSelections) {
      await deleteSelection(selection, now);
    }

    for (const version of versions) {
      const deletedVersion = { ...version, deleted_at: now, updated_at: now };

      assertValidInterval(deletedVersion);
      await writeVersion({ action: 'DELETE', plan: deletedVersion }, now);
    }
  });
}

/**
 * Applies one change to a user's tariffs and queues it for sync, or refuses it and
 * writes nothing. Works offline.
 *
 * A change to an existing tariff names it together with the versions the user saw
 * when opening it. A change that breaks a tariff rule throws a
 * `TariffChangeRefusedError`, whose message can be shown as is. The provider checks
 * throw `DuplicateProviderNameError` or `ProviderReferenceUnavailableError`.
 */
export async function changeTariff(change: TariffChange): Promise<void> {
  await (change.kind === 'delete' ? deleteTariff(change.tariff) : saveChange(change));
}
