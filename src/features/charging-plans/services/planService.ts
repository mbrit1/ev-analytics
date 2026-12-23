import { db, type ChargingPlan } from '../../../infra/db';
import {
  addUtcDays,
  buildLogicalTariffs,
  formatLongDisplayDate,
  formatUtcDate,
  getLogicalTariffKey,
  hydrateChargingPlanDates,
  normalizeTariffName,
  resolveEffectivePlanForDate,
} from '../model/logicalTariffs';
import {
  assertNoLogicalIdentityOverlap,
  assertNoLogicalTimelineOverlap,
  assertNoPaidTariffOverlap,
  periodsOverlap,
} from '../model/chargingPlanInvariants';
import { applyTariffChange, removeTariff, validatePlan } from './tariffTimeline';

export { PaidTariffOverlapError } from '../model/chargingPlanInvariants';

export interface LogicalTariffIdentityInput {
  userId: string;
  providerId: string;
  name: string;
}

export interface TariffPriceInput {
  ac_price_per_kwh?: number;
  dc_price_per_kwh?: number;
  roaming_ac_price_per_kwh?: number;
  roaming_dc_price_per_kwh?: number;
  monthly_base_fee: number;
  session_fee: number;
}

export interface ScheduleTemporaryPromotionInput extends LogicalTariffIdentityInput {
  promoStart: Date;
  promoEndInclusive: Date;
  prices: TariffPriceInput;
}

export interface UpdateCurrentTariffVersionInput extends LogicalTariffIdentityInput {
  currentVersionId: string;
  validFrom: Date;
  validTo?: Date | null;
  nextName: string;
  prices: TariffPriceInput;
  affiliation?: string;
  notes?: string;
}

export interface CreateSuccessorTariffVersionInput extends LogicalTariffIdentityInput {
  effectiveFrom: Date;
  validTo?: Date | null;
  nextName: string;
  prices: TariffPriceInput;
  affiliation?: string;
  notes?: string;
}

/** Edits one not-yet-started version, identified by the exact row the user opened. */
export interface UpdateScheduledTariffVersionInput extends LogicalTariffIdentityInput {
  versionSnapshot: TariffVersionSnapshot;
  prices: TariffPriceInput;
  affiliation?: string;
  notes?: string;
}

/** Version fields captured when the user opened a form or confirmation, used to detect stale writes. */
export interface TariffVersionSnapshot {
  id: string;
  updated_at: Date;
  valid_from: Date;
  valid_to: Date | null;
}

/** Owner-scoped request to retire one logical tariff on an inclusive UTC date. */
/** Immutable version fields presented to the user when retirement is confirmed. */
export type RetirementVersionSnapshot = TariffVersionSnapshot;

export interface RetireLogicalTariffInput extends LogicalTariffIdentityInput {
  retirementDate: Date;
  versionSnapshot: readonly RetirementVersionSnapshot[];
}

/** Describes a replacement for the sole currently overlapping paid tariff. */
export interface SwitchActivePaidTariffInput {
  candidate: ChargingPlan;
  incumbentId: string;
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

function buildLogicalTariffMissingError(providerId: string, name: string): Error {
  return new Error(`No active tariff baseline exists for ${providerId}::${normalizeTariffName(name)}`);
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

export async function saveChargingPlan(plan: ChargingPlan): Promise<void> {
  validatePlan(plan);
  const incoming = hydrateChargingPlanDates(plan);

  await applyTariffChange(
    { userId: incoming.user_id, providerId: incoming.provider_id, versionId: incoming.id },
    ({ now, storedRow: existing, storedTariffVersions, providerVersions, versionsOf }) => {
      if (existing) {
        assertLogicalTariffIsMutable(storedTariffVersions());
      }

      const overlapsOwnTariff = versionsOf(incoming.name).some((version) => (
        version.id !== incoming.id
        && periodsOverlap(incoming.valid_from, incoming.valid_to, version.valid_from, version.valid_to)
      ));

      if (overlapsOwnTariff) {
        throw new Error('Tariff validity overlaps with an existing active version for this provider and name');
      }

      assertNoPaidTariffOverlap([incoming], providerVersions());

      return [{
        action: existing ? 'UPDATE' : 'INSERT',
        plan: {
          ...incoming,
          name: trimPlanName(incoming.name),
          created_at: existing?.created_at || now,
          updated_at: now,
        },
      }];
    },
  );
}

export async function switchActivePaidTariff(
  input: SwitchActivePaidTariffInput,
): Promise<void> {
  const candidate = hydrateChargingPlanDates(input.candidate);
  validatePlan(candidate);

  await applyTariffChange(
    { userId: candidate.user_id, providerId: candidate.provider_id, versionId: candidate.id },
    ({ now, storedRow, providerVersions }) => {
      if (candidate.deleted_at || candidate.monthly_base_fee <= 0) {
        throw new Error('Paid tariff switch requires a positive monthly base fee candidate');
      }

      if (storedRow) {
        throw new Error('Paid tariff switch candidate already exists');
      }

      const versionsAtProvider = providerVersions();
      const overlappingPaidTariffs = versionsAtProvider.filter((plan) => (
        plan.monthly_base_fee > 0
        && periodsOverlap(
          candidate.valid_from,
          candidate.valid_to,
          plan.valid_from,
          plan.valid_to,
        )
      ));
      const incumbent = overlappingPaidTariffs.find((plan) => plan.id === input.incumbentId);

      if (
        overlappingPaidTariffs.length !== 1
        || !incumbent
        || incumbent.valid_from.getTime() >= candidate.valid_from.getTime()
      ) {
        throw new Error(
          'Paid tariff switch requires one earlier active paid tariff; correct the existing tariff dates',
        );
      }

      const incumbentLogicalTariffKey = getLogicalTariffKey(incumbent);
      assertLogicalTariffIsMutable(versionsAtProvider.filter(
        (plan) => getLogicalTariffKey(plan) === incumbentLogicalTariffKey,
      ));

      const closedIncumbent: ChargingPlan = {
        ...incumbent,
        valid_to: candidate.valid_from,
        updated_at: now,
      };
      const candidateToInsert: ChargingPlan = {
        ...candidate,
        name: trimPlanName(candidate.name),
        created_at: now,
        updated_at: now,
      };
      const logicalTariffConflict = versionsAtProvider
        .map((plan) => plan.id === closedIncumbent.id ? closedIncumbent : plan)
        .find((plan) => (
          normalizeTariffName(plan.name) === normalizeTariffName(candidateToInsert.name)
          && periodsOverlap(
            candidateToInsert.valid_from,
            candidateToInsert.valid_to,
            plan.valid_from,
            plan.valid_to,
          )
        ));

      if (logicalTariffConflict) {
        throw new Error('Tariff validity overlaps with an existing active version for this provider and name');
      }

      validatePlan(closedIncumbent);
      validatePlan(candidateToInsert);
      assertNoPaidTariffOverlap([closedIncumbent, candidateToInsert], versionsAtProvider);

      return [
        { action: 'UPDATE', plan: closedIncumbent },
        { action: 'INSERT', plan: candidateToInsert },
      ];
    },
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

function matchesVersionSnapshot(version: ChargingPlan, expected: TariffVersionSnapshot): boolean {
  return expected.id === version.id
    && expected.updated_at.getTime() === version.updated_at.getTime()
    && expected.valid_from.getTime() === version.valid_from.getTime()
    && (expected.valid_to?.getTime() ?? null) === (version.valid_to?.getTime() ?? null);
}

function assertRetirementSnapshotMatches(
  versions: readonly ChargingPlan[],
  snapshot: readonly RetirementVersionSnapshot[],
): void {
  const snapshotById = new Map(snapshot.map((version) => [version.id, version]));

  if (snapshotById.size !== snapshot.length || snapshotById.size !== versions.length) {
    throw new Error('Tariff retirement confirmation is stale');
  }

  const matches = versions.every((version) => {
    const expected = snapshotById.get(version.id);

    return expected != null && matchesVersionSnapshot(version, expected);
  });

  if (!matches) {
    throw new Error('Tariff retirement confirmation is stale');
  }
}

function assertLogicalTariffIsMutable(versions: ChargingPlan[]): void {
  const [logicalTariff] = buildLogicalTariffs(versions, new Date());

  if (logicalTariff?.lifecycle.kind === 'retired') {
    throw new Error('Cannot modify a retired logical tariff');
  }
}

/**
 * Retires one user-owned logical tariff without altering selections, sessions, or unrelated plans.
 */
export async function retireLogicalTariff(input: RetireLogicalTariffInput): Promise<void> {
  await applyTariffChange(input, ({ now, providerVersions, versionsOf }) => {
    const versions = versionsOf(input.name);
    assertRetirementSnapshotMatches(versions, input.versionSnapshot);

    const retirementDate = startOfUtcDay(input.retirementDate);
    if (retirementDate.getTime() !== startOfUtcDay(new Date()).getTime()) {
      throw new Error('Tariff retirement confirmation is stale');
    }

    const retirementBoundary = addUtcDays(retirementDate, 1);
    const currentVersion = resolveEffectivePlanForDate(versions, retirementDate);

    if (!currentVersion) {
      const finalVersion = versions.at(-1);

      if (finalVersion?.valid_to?.getTime() === retirementDate.getTime()) {
        throw new Error('Retirement must not extend an expired tariff version');
      }

      throw new Error('No applicable tariff version exists for retirement date');
    }

    if (currentVersion.valid_to != null && retirementBoundary.getTime() > currentVersion.valid_to.getTime()) {
      throw new Error('Retirement must not extend an expired tariff version');
    }

    const closedCurrentVersion: ChargingPlan = {
      ...currentVersion,
      valid_to: retirementBoundary,
      updated_at: now,
    };
    const cancelledFutureVersions = versions
      .filter((version) => version.valid_from.getTime() > retirementDate.getTime())
      .map((version) => ({
        ...version,
        deleted_at: now,
        updated_at: now,
      }));

    validatePlan(closedCurrentVersion);
    cancelledFutureVersions.forEach(validatePlan);
    const cancelledVersionIds = new Set(cancelledFutureVersions.map((version) => version.id));
    const resultingVersions = versions.map((version) => {
      if (version.id === closedCurrentVersion.id) {
        return closedCurrentVersion;
      }

      return cancelledVersionIds.has(version.id)
        ? cancelledFutureVersions.find((cancelled) => cancelled.id === version.id)!
        : version;
    });
    assertNoLogicalTimelineOverlap(resultingVersions);
    assertNoPaidTariffOverlap([closedCurrentVersion, ...cancelledFutureVersions], providerVersions());

    return [
      { action: 'UPDATE', plan: closedCurrentVersion },
      ...cancelledFutureVersions.map((plan) => ({ action: 'DELETE' as const, plan })),
    ];
  });
}

export async function scheduleTemporaryPromotion(
  input: ScheduleTemporaryPromotionInput
): Promise<void> {
  await applyTariffChange(input, ({ now, providerVersions, versionsOf }) => {
    if (input.promoEndInclusive.getTime() < input.promoStart.getTime()) {
      throw new Error('promoEndInclusive must be on or after promoStart');
    }

    const versions = versionsOf(input.name);
    assertLogicalTariffIsMutable(versions);
    const baseline = resolveEffectivePlanForDate(versions, input.promoStart);

    if (!baseline) {
      throw buildLogicalTariffMissingError(input.providerId, input.name);
    }

    if (input.promoStart.getTime() <= baseline.valid_from.getTime()) {
      throw new Error('promoStart must be after the current baseline start date');
    }

    const restoreFrom = addUtcDays(input.promoEndInclusive, 1);

    const conflictingVersion = findFirstVersionStartingWithin(
      versions,
      input.promoStart,
      restoreFrom
    ) ?? findVersionStartingExactlyAt(versions, restoreFrom);

    if (conflictingVersion) {
      throw new Error(
        `Cannot schedule promotion because version starting ${formatUtcDate(conflictingVersion.valid_from)} already exists`
      );
    }

    if (baseline.valid_to != null && restoreFrom.getTime() >= baseline.valid_to.getTime()) {
      throw new Error('Promotion must leave time to restore the baseline before it ends');
    }

    const closedBaseline: ChargingPlan = {
      ...baseline,
      valid_to: input.promoStart,
      updated_at: now
    };
    const promotion = buildSuccessorFromBaseline(
      baseline,
      input,
      input.prices,
      input.promoStart,
      restoreFrom,
      now
    );
    const restoration = buildRestorationFromBaseline(baseline, input, restoreFrom, now);

    validatePlan(closedBaseline);
    validatePlan(promotion);
    validatePlan(restoration);
    assertNoPaidTariffOverlap(
      [closedBaseline, promotion, restoration],
      providerVersions(),
    );

    return [
      { action: 'UPDATE', plan: closedBaseline },
      { action: 'INSERT', plan: promotion },
      { action: 'INSERT', plan: restoration },
    ];
  });
}

/**
 * A changed end date must still meet the next version, so editing one version
 * never opens a gap or overlap. An unchanged end date always passes, which keeps
 * prices editable on timelines that are already broken.
 */
function assertEndDateKeepsBoundary(
  versions: readonly ChargingPlan[],
  edited: ChargingPlan,
  validTo: Date | null,
): void {
  const nextVersion = versions.find((version) => version.valid_from.getTime() > edited.valid_from.getTime());
  const endTime = validTo?.getTime() ?? null;

  if (
    !nextVersion
    || endTime === (edited.valid_to?.getTime() ?? null)
    || endTime === nextVersion.valid_from.getTime()
  ) {
    return;
  }

  throw new Error(
    `Upcoming prices start on ${formatLongDisplayDate(nextVersion.valid_from)}. Keep Valid to as it is, or set it to ${formatLongDisplayDate(addUtcDays(nextVersion.valid_from, -1))}.`
  );
}

export async function updateCurrentTariffVersion(
  input: UpdateCurrentTariffVersionInput
): Promise<void> {
  await applyTariffChange(input, ({ now, providerVersions, versionsOf }) => {
    const sourceVersions = versionsOf(input.name);
    assertLogicalTariffIsMutable(sourceVersions);

    const currentVersion = sourceVersions.find((version) => version.id === input.currentVersionId);
    if (!currentVersion) {
      throw new Error('Current tariff version no longer exists');
    }

    if (currentVersion.valid_from.getTime() !== input.validFrom.getTime()) {
      throw new Error('Current tariff update requires an unchanged valid_from date');
    }

    const destinationVersions = versionsOf(input.nextName)
      .filter((version) => !sourceVersions.some((source) => source.id === version.id));

    const nextName = trimPlanName(input.nextName);
    const shouldUpdateValidTo = Object.prototype.hasOwnProperty.call(input, 'validTo');
    if (shouldUpdateValidTo) {
      assertEndDateKeepsBoundary(sourceVersions, currentVersion, input.validTo ?? null);
    }
    const updatedVersions = sourceVersions.map((version) => {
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

    updatedVersions.forEach(validatePlan);
    assertNoLogicalIdentityOverlap(
      updatedVersions,
      destinationVersions,
      { providerId: input.providerId, name: input.nextName }
    );
    assertNoPaidTariffOverlap(updatedVersions, providerVersions());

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
  await applyTariffChange(input, ({ now, providerVersions, versionsOf }) => {
    const versions = versionsOf(input.name);
    const scheduledVersion = versions.find((version) => version.id === input.versionSnapshot.id);

    if (!scheduledVersion) {
      throw new Error('This scheduled tariff no longer exists. Return to the tariff list and try again.');
    }

    if (scheduledVersion.valid_from.getTime() <= startOfUtcDay(now).getTime()) {
      throw new Error('This tariff has already started. Return to the tariff list and edit the current tariff instead.');
    }

    if (!matchesVersionSnapshot(scheduledVersion, input.versionSnapshot)) {
      throw new Error('This scheduled tariff changed since you opened it. Return to the tariff list and open it again.');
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

    assertNoPaidTariffOverlap([updatedVersion], providerVersions());

    return [{ action: 'UPDATE', plan: updatedVersion }];
  });
}

/** Explains why a successor cannot start on an occupied date and what to do instead. */
function buildOccupiedStartError(existing: ChargingPlan): Error {
  const start = formatLongDisplayDate(existing.valid_from);

  return existing.valid_from.getTime() > startOfUtcDay(new Date()).getTime()
    ? new Error(
      `A tariff update is already scheduled for ${start}. To change it, choose “Edit scheduled tariff” from the tariff’s actions menu, or pick a later start date.`
    )
    : new Error(`A tariff version already starts on ${start}. Pick a later start date.`);
}

export async function createSuccessorTariffVersion(
  input: CreateSuccessorTariffVersionInput
): Promise<void> {
  await applyTariffChange(input, ({ now, providerVersions, versionsOf }) => {
    const versions = versionsOf(input.name);
    assertLogicalTariffIsMutable(versions);
    const baseline = resolveEffectivePlanForDate(versions, input.effectiveFrom);

    if (!baseline) {
      throw new Error(
        `This tariff is not active on ${formatLongDisplayDate(input.effectiveFrom)}. Pick a start date within its validity.`
      );
    }

    if (input.effectiveFrom.getTime() <= baseline.valid_from.getTime()) {
      throw buildOccupiedStartError(baseline);
    }

    const conflictingVersion = findFirstVersionStartingWithin(versions, input.effectiveFrom);

    if (conflictingVersion) {
      throw buildOccupiedStartError(conflictingVersion);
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

    const destinationVersions = versionsOf(input.nextName)
      .filter((version) => !versions.some((source) => source.id === version.id));
    const overlappingDestination = destinationVersions.find((destination) => (
      periodsOverlap(successor.valid_from, successor.valid_to, destination.valid_from, destination.valid_to)
    ));

    if (overlappingDestination) {
      throw new Error(
        `Tariff identity overlaps an existing active logical tariff for ${getLogicalTariffKey({
          provider_id: input.providerId,
          name: input.nextName
        })}`
      );
    }

    const closedBaseline: ChargingPlan = {
      ...baseline,
      valid_to: input.effectiveFrom,
      updated_at: now
    };

    validatePlan(closedBaseline);
    validatePlan(successor);
    assertNoPaidTariffOverlap([closedBaseline, successor], providerVersions());

    return [
      { action: 'UPDATE', plan: closedBaseline },
      { action: 'INSERT', plan: successor },
    ];
  });
}

export async function deleteLogicalTariff(input: LogicalTariffIdentityInput): Promise<void> {
  await removeTariff(input);
}
