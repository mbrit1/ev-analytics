import {
  createSyncOutboxEntry,
  db,
  type ChargingPlan,
  type ProviderPlanSelection,
} from '../../../infra/db';
import { hydrateChargingPlanDates, normalizeTariffName } from '../model/logicalTariffs';
import { assertOwnedProviderReference } from './providerService';

/*
 * Every change the user makes to their tariffs is written here; sync and provider
 * conflict recovery write rows themselves. Rows and their queue entries are read
 * and saved in one transaction, so a refused or failed change leaves nothing
 * behind.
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

/** What a change is about, used to decide which stored rows to read. */
export interface TariffChangeTarget extends TariffProviderScope {
  /** Row the change names, read even if it is deleted or stored under another provider. */
  versionId?: string;
}

/** One tariff version to save and queue for sync. */
export interface TariffVersionWrite {
  action: 'INSERT' | 'UPDATE' | 'DELETE';
  plan: ChargingPlan;
}

/**
 * Stored state a change decides from, read inside its write transaction.
 *
 * Dates are converted only for the rows a change asks for, so an unreadable row
 * elsewhere at the provider does not block a change that never reads it.
 */
export interface StoredTariffs {
  /** Time of the change; rows the change stamps must use it, as their queue entries do. */
  now: Date;
  /** The row named by `versionId` as stored, even if it is deleted. */
  storedRow: ChargingPlan | undefined;
  /** Non-deleted versions of the tariff `storedRow` belongs to, wherever it is stored. */
  storedTariffVersions: () => ChargingPlan[];
  /** Non-deleted versions of all the user's tariffs at the target provider. */
  providerVersions: () => ChargingPlan[];
  /** Non-deleted versions of one tariff at the target provider, in date order. */
  versionsOf: (name: string) => ChargingPlan[];
}

function assertIntegerCents(value: number, fieldName: string): void {
  if (!Number.isInteger(value)) {
    throw new Error(`${fieldName} must be an integer number of cents`);
  }
}

function assertNonNegative(value: number, fieldName: string): void {
  if (value < 0) {
    throw new Error(`${fieldName} must be non-negative`);
  }
}

function assertNonNegativeNullable(value: number | undefined, fieldName: string): void {
  if (value == null) return;
  assertIntegerCents(value, fieldName);
  assertNonNegative(value, fieldName);
}

function assertValidPlanInterval(plan: ChargingPlan): void {
  const validFrom = plan.valid_from.getTime();
  if (Number.isNaN(validFrom)) {
    throw new Error('valid_from must be a valid date');
  }

  if (plan.valid_to == null) {
    return;
  }

  const validTo = plan.valid_to.getTime();
  if (Number.isNaN(validTo)) {
    throw new Error('valid_to must be a valid date');
  }

  if (validTo < validFrom) {
    throw new Error('valid_to must be on or after valid_from');
  }
}

/** Rejects a tariff version with invalid dates, money or no pricing at all. */
export function validatePlan(plan: ChargingPlan): void {
  assertValidPlanInterval(plan);
  assertNonNegativeNullable(plan.ac_price_per_kwh, 'ac_price_per_kwh');
  assertNonNegativeNullable(plan.dc_price_per_kwh, 'dc_price_per_kwh');
  assertNonNegativeNullable(plan.roaming_ac_price_per_kwh, 'roaming_ac_price_per_kwh');
  assertNonNegativeNullable(plan.roaming_dc_price_per_kwh, 'roaming_dc_price_per_kwh');
  assertIntegerCents(plan.monthly_base_fee, 'monthly_base_fee');
  assertNonNegative(plan.monthly_base_fee, 'monthly_base_fee');
  assertIntegerCents(plan.session_fee, 'session_fee');
  assertNonNegative(plan.session_fee, 'session_fee');

  const hasMeaningfulPricing = [
    plan.ac_price_per_kwh,
    plan.dc_price_per_kwh,
    plan.roaming_ac_price_per_kwh,
    plan.roaming_dc_price_per_kwh
  ].some((value) => value != null)
    || plan.monthly_base_fee > 0
    || plan.session_fee > 0;

  if (!hasMeaningfulPricing) {
    throw new Error('charging plan requires at least one price or fee value');
  }
}

async function loadStoredTariffs(target: TariffChangeTarget): Promise<StoredTariffs> {
  const storedRow = target.versionId == null
    ? undefined
    : await db.charging_plans.get(target.versionId);
  const providerIds = [...new Set([target.providerId, storedRow?.provider_id ?? target.providerId])];
  const rows = await db.charging_plans
    .where('provider_id')
    .anyOf(providerIds)
    .filter((plan) => !plan.deleted_at)
    .toArray();

  const versionsIn = ({ userId, providerId }: TariffProviderScope): ChargingPlan[] => rows.filter((plan) => (
    plan.user_id === userId && plan.provider_id === providerId
  ));
  const tariffVersions = (scope: TariffProviderScope, name: string): ChargingPlan[] => {
    const normalizedName = normalizeTariffName(name);

    return versionsIn(scope)
      .filter((plan) => normalizeTariffName(plan.name) === normalizedName)
      .map(hydrateChargingPlanDates)
      .sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime());
  };

  return {
    now: new Date(),
    storedRow,
    storedTariffVersions: () => (storedRow
      ? tariffVersions({ userId: storedRow.user_id, providerId: storedRow.provider_id }, storedRow.name)
      : []),
    providerVersions: () => versionsIn(target).map(hydrateChargingPlanDates),
    versionsOf: (name) => tariffVersions(target, name),
  };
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
 * `change` checks the stored tariffs and returns the versions to save, in the
 * order they must reach the server. Throwing refuses the whole change.
 */
export async function applyTariffChange(
  target: TariffChangeTarget,
  change: (stored: StoredTariffs) => readonly TariffVersionWrite[],
): Promise<void> {
  await db.transaction('rw', db.providers, db.charging_plans, db.sync_outbox, async () => {
    await assertOwnedProviderReference(target.userId, target.providerId);
    const stored = await loadStoredTariffs(target);

    for (const write of change(stored)) {
      validatePlan(write.plan);
      await writeVersion(write, stored.now);
    }
  });
}

/**
 * Soft-deletes every version of one tariff and the plan selections that point at
 * them. Only dates are validated, so a tariff with bad prices can be removed.
 * Deleting a tariff that no longer exists does nothing.
 */
export async function removeTariff(tariff: LogicalTariffIdentityInput): Promise<void> {
  await db.transaction('rw', db.providers, db.charging_plans, db.provider_plan_selections, db.sync_outbox, async () => {
    const { now, versionsOf } = await loadStoredTariffs(tariff);
    const versions = versionsOf(tariff.name);

    if (versions.length === 0) {
      return;
    }

    await assertOwnedProviderReference(tariff.userId, tariff.providerId);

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
