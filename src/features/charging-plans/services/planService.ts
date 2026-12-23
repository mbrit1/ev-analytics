import { db, type ChargingPlan } from '../../../infra/db';
import {
  addUtcDays,
  formatLongDisplayDate,
  getLogicalTariffKey,
  hydrateChargingPlanDates,
  resolveEffectivePlanForDate,
} from '../model/logicalTariffs';
import { periodsOverlap } from '../model/chargingPlanInvariants';
import { TariffChangeRefusedError } from '../model/tariffChangeRefusal';
import type { TariffVersionSnapshot } from '../model/tariffTimelineRules';
import {
  applyTariffChange,
  removeTariff,
  validatePlan,
  type LogicalTariffIdentityInput,
  type OpenedTariffInput,
} from './tariffTimeline';

export { PaidTariffOverlapError } from '../model/chargingPlanInvariants';
export type { LogicalTariffIdentityInput, OpenedTariffInput } from './tariffTimeline';

export interface TariffPriceInput {
  ac_price_per_kwh?: number;
  dc_price_per_kwh?: number;
  roaming_ac_price_per_kwh?: number;
  roaming_dc_price_per_kwh?: number;
  monthly_base_fee: number;
  session_fee: number;
}

export interface ScheduleTemporaryPromotionInput extends OpenedTariffInput {
  promoStart: Date;
  promoEndInclusive: Date;
  prices: TariffPriceInput;
}

export interface UpdateCurrentTariffVersionInput extends OpenedTariffInput {
  currentVersionId: string;
  validFrom: Date;
  validTo?: Date | null;
  nextName: string;
  prices: TariffPriceInput;
  affiliation?: string;
  notes?: string;
}

export interface CreateSuccessorTariffVersionInput extends OpenedTariffInput {
  effectiveFrom: Date;
  validTo?: Date | null;
  nextName: string;
  prices: TariffPriceInput;
  affiliation?: string;
  notes?: string;
}

/** Edits one not-yet-started version of the opened tariff. */
export interface UpdateScheduledTariffVersionInput extends OpenedTariffInput {
  versionId: string;
  prices: TariffPriceInput;
  affiliation?: string;
  notes?: string;
}

/** Owner-scoped request to retire one logical tariff on an inclusive UTC date. */
export interface RetireLogicalTariffInput extends OpenedTariffInput {
  retirementDate: Date;
}

/** Describes a replacement for the sole currently overlapping paid tariff. */
export interface SwitchActivePaidTariffInput {
  candidate: ChargingPlan;
  incumbent: Pick<ChargingPlan, 'id' | 'name'>;
  /** All versions of the incumbent's tariff when the switch was offered. */
  openedVersions: readonly TariffVersionSnapshot[];
}

function startOfUtcDay(date: Date): Date {
  const time = date.getTime();
  if (Number.isNaN(time)) {
    throw new Error('retirementDate must be a valid date');
  }

  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function trimPlanName(name: string): string {
  return (name ?? '').trim();
}

function sortPlansByStartDate(plans: ChargingPlan[]): ChargingPlan[] {
  return [...plans].sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime());
}

function buildNotActiveError(date: Date): TariffChangeRefusedError {
  return new TariffChangeRefusedError(
    'dates',
    `This tariff is not active on ${formatLongDisplayDate(date)}. Pick a start date within its validity.`,
  );
}

function findFirstVersionStartingWithin(
  versions: ChargingPlan[],
  startInclusive: Date,
  endExclusive?: Date
): ChargingPlan | undefined {
  return versions.find((version) => {
    const startsAt = version.valid_from.getTime();
    return startsAt >= startInclusive.getTime()
      && (endExclusive == null || startsAt < endExclusive.getTime());
  });
}

function findVersionStartingExactlyAt(
  versions: ChargingPlan[],
  at: Date
): ChargingPlan | undefined {
  return versions.find((version) => version.valid_from.getTime() === at.getTime());
}

function buildPlanFromIdentityAndPrices(
  identity: LogicalTariffIdentityInput,
  prices: TariffPriceInput,
  now: Date,
  overrides: Partial<ChargingPlan>
): ChargingPlan {
  return {
    id: crypto.randomUUID(),
    user_id: identity.userId,
    provider_id: identity.providerId,
    name: trimPlanName(identity.name),
    valid_from: now,
    created_at: now,
    updated_at: now,
    ...prices,
    ...overrides
  };
}

function buildSuccessorFromBaseline(
  baseline: ChargingPlan,
  identity: LogicalTariffIdentityInput,
  prices: TariffPriceInput,
  validFrom: Date,
  validTo: Date | null | undefined,
  now: Date
): ChargingPlan {
  return buildPlanFromIdentityAndPrices(identity, prices, now, {
    valid_from: validFrom,
    valid_to: validTo ?? null,
    affiliation: baseline.affiliation,
    notes: baseline.notes
  });
}

function buildRestorationFromBaseline(
  baseline: ChargingPlan,
  identity: LogicalTariffIdentityInput,
  validFrom: Date,
  now: Date
): ChargingPlan {
  return {
    ...baseline,
    id: crypto.randomUUID(),
    user_id: identity.userId,
    provider_id: identity.providerId,
    name: trimPlanName(identity.name),
    valid_from: validFrom,
    created_at: now,
    updated_at: now
  };
}

/** Adds a tariff, or a further version to one that was retired. Stored versions are never overwritten. */
export async function saveChargingPlan(plan: ChargingPlan): Promise<void> {
  const incoming = hydrateChargingPlanDates(plan);

  await applyTariffChange(
    { userId: incoming.user_id, providerId: incoming.provider_id },
    null,
    ({ now }) => [{
      action: 'INSERT',
      plan: { ...incoming, name: trimPlanName(incoming.name), created_at: now, updated_at: now },
    }],
  );
}

export async function switchActivePaidTariff(
  input: SwitchActivePaidTariffInput,
): Promise<void> {
  const candidate = hydrateChargingPlanDates(input.candidate);
  validatePlan(candidate);

  if (candidate.deleted_at || candidate.monthly_base_fee <= 0) {
    throw new Error('Paid tariff switch requires a positive monthly base fee candidate');
  }

  await applyTariffChange(
    { userId: candidate.user_id, providerId: candidate.provider_id },
    { name: input.incumbent.name, openedVersions: input.openedVersions },
    ({ now, providerVersions }) => {
      const overlappingPaidTariffs = providerVersions().filter((plan) => (
        plan.monthly_base_fee > 0
        && periodsOverlap(
          candidate.valid_from,
          candidate.valid_to,
          plan.valid_from,
          plan.valid_to,
        )
      ));
      const incumbent = overlappingPaidTariffs.find((plan) => plan.id === input.incumbent.id);

      if (
        overlappingPaidTariffs.length !== 1
        || !incumbent
        || incumbent.valid_from.getTime() >= candidate.valid_from.getTime()
      ) {
        throw new TariffChangeRefusedError(
          'paid-overlap',
          'Switching needs exactly one earlier tariff with a monthly fee. Correct the existing tariff dates first.',
        );
      }

      return [
        { action: 'UPDATE', plan: { ...incumbent, valid_to: candidate.valid_from, updated_at: now } },
        {
          action: 'INSERT',
          plan: { ...candidate, name: trimPlanName(candidate.name), created_at: now, updated_at: now },
        },
      ];
    },
    { allowsGap: true },
  );
}

export async function getChargingPlanVersions(userId: string): Promise<ChargingPlan[]> {
  const plans = await db.charging_plans
    .filter((plan) => plan.user_id === userId && !plan.deleted_at)
    .toArray();

  return plans.map(hydrateChargingPlanDates);
}

/**
 * Loads the user-owned historical plan rows needed by referenced sessions.
 *
 * Exact referenced versions establish which logical tariffs are in scope;
 * unresolved or cross-user ids remain absent. Matching siblings include
 * soft-deleted rows so callers can reconstruct the complete tariff timeline.
 */
export async function getChargingPlanHistory(
  userId: string,
  referencedPlanIds: readonly string[]
): Promise<ChargingPlan[]> {
  const distinctPlanIds = [...new Set(referencedPlanIds)];
  if (distinctPlanIds.length === 0) {
    return [];
  }

  const referencedPlans = (await db.charging_plans.bulkGet(distinctPlanIds))
    .filter((plan): plan is ChargingPlan => plan !== undefined && plan.user_id === userId)
    .map(hydrateChargingPlanDates);
  if (referencedPlans.length === 0) {
    return [];
  }

  const logicalTariffKeys = new Set(referencedPlans.map(getLogicalTariffKey));
  const providerIds = [...new Set(referencedPlans.map((plan) => plan.provider_id))];
  const relatedPlans = await db.charging_plans
    .where('provider_id')
    .anyOf(providerIds)
    .filter((plan) => (
      plan.user_id === userId
      && logicalTariffKeys.has(getLogicalTariffKey(plan))
    ))
    .toArray();

  return sortPlansByStartDate(relatedPlans.map(hydrateChargingPlanDates));
}

/**
 * Retires one user-owned logical tariff without altering selections, sessions, or unrelated plans.
 */
export async function retireLogicalTariff(input: RetireLogicalTariffInput): Promise<void> {
  await applyTariffChange(input, input, ({ now, versions }) => {
    const retirementDate = startOfUtcDay(input.retirementDate);
    if (retirementDate.getTime() !== startOfUtcDay(now).getTime()) {
      throw new TariffChangeRefusedError(
        'changed',
        'A new day has started since you opened this. Return to the tariff list and try again.',
      );
    }

    const currentVersion = resolveEffectivePlanForDate(versions, retirementDate);
    if (!currentVersion) {
      throw new TariffChangeRefusedError('dates', 'This tariff has no prices today, so it cannot be retired.');
    }

    return [
      {
        action: 'UPDATE',
        plan: { ...currentVersion, valid_to: addUtcDays(retirementDate, 1), updated_at: now },
      },
      ...versions
        .filter((version) => version.valid_from.getTime() > retirementDate.getTime())
        .map((version) => ({
          action: 'DELETE' as const,
          plan: { ...version, deleted_at: now, updated_at: now },
        })),
    ];
  });
}

export async function scheduleTemporaryPromotion(
  input: ScheduleTemporaryPromotionInput
): Promise<void> {
  await applyTariffChange(input, input, ({ now, versions }) => {
    if (input.promoEndInclusive.getTime() < input.promoStart.getTime()) {
      throw new TariffChangeRefusedError('dates', 'The promotion must not end before it starts.');
    }

    const baseline = resolveEffectivePlanForDate(versions, input.promoStart);

    if (!baseline) {
      throw buildNotActiveError(input.promoStart);
    }

    if (input.promoStart.getTime() <= baseline.valid_from.getTime()) {
      throw new TariffChangeRefusedError(
        'dates',
        `The promotion must start after ${formatLongDisplayDate(baseline.valid_from)}, when the prices it replaces begin.`,
      );
    }

    const restoreFrom = addUtcDays(input.promoEndInclusive, 1);
    const conflictingVersion = findFirstVersionStartingWithin(versions, input.promoStart, restoreFrom)
      ?? findVersionStartingExactlyAt(versions, restoreFrom);

    if (conflictingVersion) {
      throw new TariffChangeRefusedError(
        'dates',
        `Other prices start on ${formatLongDisplayDate(conflictingVersion.valid_from)}. The promotion must end at least two days before.`,
      );
    }

    if (baseline.valid_to != null && restoreFrom.getTime() >= baseline.valid_to.getTime()) {
      throw new TariffChangeRefusedError(
        'dates',
        `The prices it replaces end on ${formatLongDisplayDate(addUtcDays(baseline.valid_to, -1))}. The promotion must end before that day.`,
      );
    }

    return [
      { action: 'UPDATE', plan: { ...baseline, valid_to: input.promoStart, updated_at: now } },
      {
        action: 'INSERT',
        plan: buildSuccessorFromBaseline(baseline, input, input.prices, input.promoStart, restoreFrom, now),
      },
      { action: 'INSERT', plan: buildRestorationFromBaseline(baseline, input, restoreFrom, now) },
    ];
  });
}

export async function updateCurrentTariffVersion(
  input: UpdateCurrentTariffVersionInput
): Promise<void> {
  await applyTariffChange(input, input, ({ now, versions }) => {
    const currentVersion = versions.find((version) => version.id === input.currentVersionId);
    if (!currentVersion) {
      throw new Error('Current tariff version no longer exists');
    }

    if (currentVersion.valid_from.getTime() !== input.validFrom.getTime()) {
      throw new Error('Current tariff update requires an unchanged valid_from date');
    }

    const nextName = trimPlanName(input.nextName);
    const shouldUpdateValidTo = Object.prototype.hasOwnProperty.call(input, 'validTo');
    const updatedVersions = versions.map((version) => {
      if (version.id !== currentVersion.id) {
        return {
          ...version,
          name: nextName,
          updated_at: now,
        };
      }

      return {
        ...version,
        name: nextName,
        valid_to: shouldUpdateValidTo ? input.validTo ?? null : version.valid_to,
        ac_price_per_kwh: input.prices.ac_price_per_kwh,
        dc_price_per_kwh: input.prices.dc_price_per_kwh,
        roaming_ac_price_per_kwh: input.prices.roaming_ac_price_per_kwh,
        roaming_dc_price_per_kwh: input.prices.roaming_dc_price_per_kwh,
        monthly_base_fee: input.prices.monthly_base_fee,
        session_fee: input.prices.session_fee,
        affiliation: Object.prototype.hasOwnProperty.call(input, 'affiliation')
          ? input.affiliation
          : version.affiliation,
        notes: Object.prototype.hasOwnProperty.call(input, 'notes')
          ? input.notes
          : version.notes,
        updated_at: now,
      };
    });

    return updatedVersions.map((plan) => ({ action: 'UPDATE', plan }));
  });
}

/**
 * Updates prices and notes on one scheduled version in place.
 *
 * Identity and validity stay fixed: renaming a single version would split it
 * from its logical tariff, and moving a boundary would open a gap or overlap.
 */
export async function updateScheduledTariffVersion(
  input: UpdateScheduledTariffVersionInput
): Promise<void> {
  await applyTariffChange(input, input, ({ now, versions }) => {
    const scheduledVersion = versions.find((version) => version.id === input.versionId);

    if (!scheduledVersion) {
      throw new Error('Scheduled tariff version no longer exists');
    }

    if (scheduledVersion.valid_from.getTime() <= startOfUtcDay(now).getTime()) {
      throw new TariffChangeRefusedError(
        'dates',
        'This tariff has already started. Return to the tariff list and edit the current tariff instead.',
      );
    }

    const updatedVersion: ChargingPlan = {
      ...scheduledVersion,
      ac_price_per_kwh: input.prices.ac_price_per_kwh,
      dc_price_per_kwh: input.prices.dc_price_per_kwh,
      roaming_ac_price_per_kwh: input.prices.roaming_ac_price_per_kwh,
      roaming_dc_price_per_kwh: input.prices.roaming_dc_price_per_kwh,
      monthly_base_fee: input.prices.monthly_base_fee,
      session_fee: input.prices.session_fee,
      affiliation: 'affiliation' in input ? input.affiliation : scheduledVersion.affiliation,
      notes: 'notes' in input ? input.notes : scheduledVersion.notes,
      updated_at: now,
    };

    return [{ action: 'UPDATE', plan: updatedVersion }];
  });
}

/** Explains why a successor cannot start on an occupied date and what to do instead. */
function buildOccupiedStartError(existing: ChargingPlan, now: Date): TariffChangeRefusedError {
  const start = formatLongDisplayDate(existing.valid_from);

  return new TariffChangeRefusedError(
    'dates',
    existing.valid_from.getTime() > startOfUtcDay(now).getTime()
      ? `A tariff update is already scheduled for ${start}. To change it, choose “Edit scheduled tariff” from the tariff’s actions menu, or pick a later start date.`
      : `A tariff version already starts on ${start}. Pick a later start date.`,
  );
}

export async function createSuccessorTariffVersion(
  input: CreateSuccessorTariffVersionInput
): Promise<void> {
  await applyTariffChange(input, input, ({ now, versions }) => {
    const baseline = resolveEffectivePlanForDate(versions, input.effectiveFrom);

    if (!baseline) {
      throw buildNotActiveError(input.effectiveFrom);
    }

    if (input.effectiveFrom.getTime() <= baseline.valid_from.getTime()) {
      throw buildOccupiedStartError(baseline, now);
    }

    const conflictingVersion = findFirstVersionStartingWithin(versions, input.effectiveFrom);

    if (conflictingVersion) {
      throw buildOccupiedStartError(conflictingVersion, now);
    }

    const successor = buildPlanFromIdentityAndPrices(
      {
        userId: input.userId,
        providerId: input.providerId,
        name: input.nextName,
      },
      input.prices,
      now,
      {
        valid_from: input.effectiveFrom,
        valid_to: Object.prototype.hasOwnProperty.call(input, 'validTo')
          ? input.validTo ?? null
          : baseline.valid_to ?? null,
        affiliation: input.affiliation ?? baseline.affiliation,
        notes: input.notes ?? baseline.notes,
      }
    );

    return [
      { action: 'UPDATE', plan: { ...baseline, valid_to: input.effectiveFrom, updated_at: now } },
      { action: 'INSERT', plan: successor },
    ];
  });
}

export async function deleteLogicalTariff(input: OpenedTariffInput): Promise<void> {
  await removeTariff(input);
}
