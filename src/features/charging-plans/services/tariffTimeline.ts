import {
  createSyncOutboxEntry,
  db,
  type ChargingPlan,
  type ProviderPlanSelection,
} from '../../../infra/db';
import { assertNoPaidTariffOverlap } from '../model/chargingPlanInvariants';
import { hydrateChargingPlanDates, normalizeTariffName } from '../model/logicalTariffs';
import { TariffChangeRefusedError } from '../model/tariffChangeRefusal';
import {
  assertNoNewGap,
  assertNoOverlap,
  assertNotRetired,
  assertUnchangedSinceOpened,
  buildChangedSinceOpenedError,
  type TariffVersionSnapshot,
} from '../model/tariffTimelineRules';
import { assertOwnedProviderReference } from './providerService';

/*
 * Every change the user makes to their tariffs is checked and written here; sync
 * and provider conflict recovery write rows themselves. The rules look at the
 * timeline a change would result in, so an operation cannot forget one. Rows and
 * their queue entries are read and saved in one transaction, so a refused or
 * failed change leaves nothing behind.
 */

/** Identifies one user's tariffs at one provider. */
export interface TariffProviderScope {
  userId: string;
  providerId: string;
}

/** Identifies one tariff, whose versions share a user, provider and name. */
export interface LogicalTariffIdentityInput extends TariffProviderScope {
  name: string;
}

/** The existing tariff a change is about, as the user saw it when opening it. */
export interface OpenedTariff {
  name: string;
  openedVersions: readonly TariffVersionSnapshot[];
}

/** Owner, provider and opened state of the tariff a change is about. */
export interface OpenedTariffInput extends LogicalTariffIdentityInput, OpenedTariff {}

/** One tariff version to save and queue for sync. */
export interface TariffVersionWrite {
  action: 'INSERT' | 'UPDATE' | 'DELETE';
  plan: ChargingPlan;
}

/** Stored state a change decides from, read inside its write transaction. */
export interface TariffChangeContext {
  /** Time of the change; rows the change stamps must use it, as their queue entries do. */
  now: Date;
  /** Non-deleted versions of the opened tariff in date order; empty when adding a tariff. */
  versions: ChargingPlan[];
  /** Non-deleted versions of all the user's tariffs at the provider. */
  providerVersions: () => ChargingPlan[];
}

/**
 * Dates are converted only for the rows that are asked for, so an unreadable row
 * elsewhere at the provider does not block a change that never reads it.
 */
interface StoredTariffs {
  providerVersions: () => ChargingPlan[];
  versionsOf: (name: string) => ChargingPlan[];
}

const PRICE_FIELD_LABELS = {
  ac_price_per_kwh: 'AC price',
  dc_price_per_kwh: 'DC price',
  roaming_ac_price_per_kwh: 'Roaming AC price',
  roaming_dc_price_per_kwh: 'Roaming DC price',
  monthly_base_fee: 'Monthly base fee',
  session_fee: 'Session fee',
} as const;

function assertValidPlanInterval(plan: ChargingPlan): void {
  const validFrom = plan.valid_from.getTime();
  const validTo = plan.valid_to?.getTime() ?? null;

  if (Number.isNaN(validFrom) || Number.isNaN(validTo)) {
    throw new TariffChangeRefusedError('dates', 'Enter a valid date.');
  }

  if (validTo != null && validTo < validFrom) {
    throw new TariffChangeRefusedError('dates', '“Valid to” must not be before “Valid from”.');
  }
}

/** Refuses a tariff version with invalid dates, money or no pricing at all. */
export function validatePlan(plan: ChargingPlan): void {
  assertValidPlanInterval(plan);

  for (const [field, label] of Object.entries(PRICE_FIELD_LABELS)) {
    const isFee = field === 'monthly_base_fee' || field === 'session_fee';
    const cents = plan[field as keyof typeof PRICE_FIELD_LABELS];

    if (cents == null && !isFee) {
      continue;
    }

    if (!Number.isInteger(cents)) {
      throw new TariffChangeRefusedError('prices', `${label} must be a whole number of cents.`);
    }

    if (cents! < 0) {
      throw new TariffChangeRefusedError('prices', `${label} must not be negative.`);
    }
  }

  const hasMeaningfulPricing = [
    plan.ac_price_per_kwh,
    plan.dc_price_per_kwh,
    plan.roaming_ac_price_per_kwh,
    plan.roaming_dc_price_per_kwh
  ].some((value) => value != null)
    || plan.monthly_base_fee > 0
    || plan.session_fee > 0;

  if (!hasMeaningfulPricing) {
    throw new TariffChangeRefusedError('prices', 'Enter at least one price or fee.');
  }
}

async function loadStoredTariffs({ userId, providerId }: TariffProviderScope): Promise<StoredTariffs> {
  const rows = await db.charging_plans
    .where('provider_id')
    .equals(providerId)
    .filter((plan) => plan.user_id === userId && !plan.deleted_at)
    .toArray();

  return {
    providerVersions: () => rows.map(hydrateChargingPlanDates),
    versionsOf: (name) => rows
      .filter((plan) => normalizeTariffName(plan.name) === normalizeTariffName(name))
      .map(hydrateChargingPlanDates)
      .sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime()),
  };
}

/** Checks the timelines that saving `writes` would result in. */
function assertResultFollowsRules(
  writes: readonly TariffVersionWrite[],
  opened: { versions: readonly ChargingPlan[]; name: string } | null,
  { versionsOf, providerVersions }: StoredTariffs,
  now: Date,
  allowsGap: boolean,
): void {
  const written = writes.map(({ plan }) => plan);
  const writtenIds = new Set(written.map((plan) => plan.id));
  const applyTo = (versions: readonly ChargingPlan[], added: readonly ChargingPlan[]): ChargingPlan[] => [
    ...versions.filter((version) => !writtenIds.has(version.id)),
    ...added.filter((plan) => !plan.deleted_at),
  ];
  const openedIds = new Set(opened?.versions.map((version) => version.id));
  const touchedNames = new Set([...(opened ? [opened.name] : []), ...written.map((plan) => plan.name)].map(normalizeTariffName));

  for (const name of touchedNames) {
    const stored = versionsOf(name);

    assertNoOverlap({
      stored,
      resulting: applyTo(stored, written.filter((plan) => normalizeTariffName(plan.name) === name)),
      openedIds,
      now,
    });
  }

  if (opened && !allowsGap) {
    assertNoNewGap(opened.versions, applyTo(opened.versions, written));
  }

  assertNoPaidTariffOverlap(written, providerVersions());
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

/**
 * Applies one change to a tariff timeline.
 *
 * `opened` is the existing tariff to change, or null when adding one. `change`
 * returns the versions to save, in the order they must reach the server. It may
 * throw to refuse what only this kind of change can get wrong; the rules shared by
 * all changes are checked here.
 *
 * `allowsGap` is for a change that ends the opened tariff on purpose.
 */
export async function applyTariffChange(
  scope: TariffProviderScope,
  opened: OpenedTariff | null,
  change: (context: TariffChangeContext) => readonly TariffVersionWrite[],
  { allowsGap = false }: { allowsGap?: boolean } = {},
): Promise<void> {
  await db.transaction('rw', db.providers, db.charging_plans, db.sync_outbox, async () => {
    await assertOwnedProviderReference(scope.userId, scope.providerId);
    const now = new Date();
    const stored = await loadStoredTariffs(scope);
    const versions = opened ? stored.versionsOf(opened.name) : [];

    if (opened) {
      assertUnchangedSinceOpened(versions, opened.openedVersions);
      assertNotRetired(versions, now);
    }

    const writes = change({ now, versions, providerVersions: stored.providerVersions });

    writes.forEach(({ plan }) => validatePlan(plan));
    await assertInsertsAreNew(writes);
    assertResultFollowsRules(writes, opened && { name: opened.name, versions }, stored, now, allowsGap);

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
export async function removeTariff(tariff: OpenedTariffInput): Promise<void> {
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

      assertValidPlanInterval(deletedVersion);
      await writeVersion({ action: 'DELETE', plan: deletedVersion }, now);
    }
  });
}
