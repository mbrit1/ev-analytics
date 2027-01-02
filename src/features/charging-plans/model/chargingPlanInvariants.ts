import type { ChargingPlan } from '../../../infra/db';
import { formatLongDisplayDate, hasPricePeriod, normalizeTariffName } from './logicalTariffs';
import { quoteTariffName, TariffChangeRefusedError } from './tariffChangeRefusal';

/** A field-addressable plan involved in a provider-rebind tariff conflict. */
export interface ProviderRebindTariffAffectedPlan {
  id: string;
  name: string;
  validFrom: Date;
  validTo: Date | null;
  source: 'staged' | 'canonical';
}

/** A normalized logical tariff timeline conflict introduced by a provider rebind. */
export interface ProviderRebindLogicalTariffOverlap {
  kind: 'logical-tariff-overlap';
  reason?: 'exact-duplicate';
  affectedPlans: readonly ProviderRebindTariffAffectedPlan[];
}

/** A positive-monthly-fee tariff conflict introduced by a provider rebind. */
export interface ProviderRebindPaidTariffOverlap {
  kind: 'paid-tariff-overlap';
  affectedPlans: readonly ProviderRebindTariffAffectedPlan[];
}

/** An invalid conflict already present entirely in the canonical remote graph. */
export interface ProviderRebindRemoteIntegrityConflict {
  kind: 'remote-integrity';
  reason: 'exact-duplicate' | 'logical-tariff-overlap' | 'paid-tariff-overlap';
  affectedPlans: readonly ProviderRebindTariffAffectedPlan[];
}

/** The safe or blocked outcome of a proposed provider rebind's tariff union. */
export type ProviderRebindTariffConflictResult =
  | { kind: 'safe' }
  | ProviderRebindLogicalTariffOverlap
  | ProviderRebindPaidTariffOverlap
  | ProviderRebindRemoteIntegrityConflict;

interface SourcedChargingPlan {
  plan: ChargingPlan;
  source: 'staged' | 'canonical';
}

/** Refusal that names the tariffs with a monthly fee, so that a switch can be offered. */
export class PaidTariffOverlapError extends TariffChangeRefusedError {
  public readonly candidate: ChargingPlan;
  /** At least one conflicting version; the message names the first. */
  public readonly conflicts: readonly ChargingPlan[];

  constructor(
    candidate: ChargingPlan,
    conflicts: readonly ChargingPlan[],
  ) {
    const [conflict] = conflicts;

    super(
      'paid-overlap',
      `${quoteTariffName(conflict.name, 'Another tariff')} already has a monthly base fee from ${formatLongDisplayDate(conflict.valid_from)}. `
      + 'Only one tariff per provider can have a monthly base fee at a time. Change the dates or remove one of the fees.',
    );
    this.name = 'PaidTariffOverlapError';
    this.candidate = candidate;
    this.conflicts = conflicts;
  }
}

const dateToComparableMs = (value: Date | null | undefined): number => {
  if (value == null) return Number.POSITIVE_INFINITY;
  return value.getTime();
};

/** Returns whether two half-open UTC plan intervals overlap. */
export const periodsOverlap = (
  leftStart: Date,
  leftEnd: Date | null | undefined,
  rightStart: Date,
  rightEnd: Date | null | undefined,
): boolean => {
  return leftStart.getTime() < dateToComparableMs(rightEnd)
    && rightStart.getTime() < dateToComparableMs(leftEnd);
};

const sameOptionalDate = (
  left: Date | null | undefined,
  right: Date | null | undefined,
): boolean => dateToComparableMs(left) === dateToComparableMs(right);

const sortKeys = (_key: string, value: unknown): unknown => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)))
    : value
);

// A structured affiliation is a fresh object on every load, so compare its content in any key order.
const isSameAffiliation = (left: ChargingPlan['affiliation'], right: ChargingPlan['affiliation']): boolean => (
  JSON.stringify(left, sortKeys) === JSON.stringify(right, sortKeys)
);

const isExactTariffDuplicate = (left: ChargingPlan, right: ChargingPlan): boolean => (
  normalizeTariffName(left.name) === normalizeTariffName(right.name)
  && left.valid_from.getTime() === right.valid_from.getTime()
  && sameOptionalDate(left.valid_to, right.valid_to)
  && left.ac_price_per_kwh === right.ac_price_per_kwh
  && left.dc_price_per_kwh === right.dc_price_per_kwh
  && left.roaming_ac_price_per_kwh === right.roaming_ac_price_per_kwh
  && left.roaming_dc_price_per_kwh === right.roaming_dc_price_per_kwh
  && left.monthly_base_fee === right.monthly_base_fee
  && left.session_fee === right.session_fee
  && isSameAffiliation(left.affiliation, right.affiliation)
  && left.notes === right.notes
);

const toAffectedPlan = ({ plan, source }: SourcedChargingPlan): ProviderRebindTariffAffectedPlan => ({
  id: plan.id,
  name: plan.name,
  validFrom: new Date(plan.valid_from),
  validTo: plan.valid_to == null ? null : new Date(plan.valid_to),
  source,
});

const findTariffConflict = (
  plans: readonly SourcedChargingPlan[],
  includePair: (left: SourcedChargingPlan, right: SourcedChargingPlan) => boolean,
): { reason: 'exact-duplicate' | 'logical-tariff-overlap' | 'paid-tariff-overlap'; plans: readonly SourcedChargingPlan[] } | null => {
  const activePlans = plans.filter(({ plan }) => !plan.deleted_at);

  for (let leftIndex = 0; leftIndex < activePlans.length; leftIndex += 1) {
    const left = activePlans[leftIndex];

    for (const right of activePlans.slice(leftIndex + 1)) {
      if (!includePair(left, right) || !periodsOverlap(
        left.plan.valid_from,
        left.plan.valid_to,
        right.plan.valid_from,
        right.plan.valid_to,
      )) {
        continue;
      }

      if (isExactTariffDuplicate(left.plan, right.plan)) {
        return { reason: 'exact-duplicate', plans: [left, right] };
      }

      if (normalizeTariffName(left.plan.name) === normalizeTariffName(right.plan.name)) {
        return { reason: 'logical-tariff-overlap', plans: [left, right] };
      }

      if (left.plan.monthly_base_fee > 0 && right.plan.monthly_base_fee > 0) {
        return { reason: 'paid-tariff-overlap', plans: [left, right] };
      }
    }
  }

  return null;
};

/**
 * Validates the complete post-rebind tariff union without mutating either graph.
 *
 * Conflicts wholly inside the canonical graph are reported as remote integrity
 * failures; every other conflict identifies staged tariff repair work.
 */
export function evaluateProviderRebindTariffConflicts(input: {
  stagedPlans: readonly ChargingPlan[];
  canonicalPlans: readonly ChargingPlan[];
}): ProviderRebindTariffConflictResult {
  const canonicalPlans = input.canonicalPlans.map((plan) => ({ plan, source: 'canonical' as const }));
  const stagedPlans = input.stagedPlans.map((plan) => ({ plan, source: 'staged' as const }));
  const canonicalConflict = findTariffConflict(canonicalPlans, () => true);

  if (canonicalConflict) {
    return {
      kind: 'remote-integrity',
      reason: canonicalConflict.reason,
      affectedPlans: canonicalConflict.plans.map(toAffectedPlan),
    };
  }

  const rebindConflict = findTariffConflict(
    [...canonicalPlans, ...stagedPlans],
    (left, right) => left.source === 'staged' || right.source === 'staged',
  );

  if (!rebindConflict) {
    return { kind: 'safe' };
  }

  if (rebindConflict.reason === 'paid-tariff-overlap') {
    return {
      kind: 'paid-tariff-overlap',
      affectedPlans: rebindConflict.plans.map(toAffectedPlan),
    };
  }

  return {
    kind: 'logical-tariff-overlap',
    ...(rebindConflict.reason === 'exact-duplicate' ? { reason: 'exact-duplicate' as const } : {}),
    affectedPlans: rebindConflict.plans.map(toAffectedPlan),
  };
}

/** Finds the versions whose monthly fee would be charged at the same time as the candidate's. */
export function findPaidTariffConflicts(candidate: ChargingPlan, others: readonly ChargingPlan[]): ChargingPlan[] {
  if (candidate.deleted_at || candidate.monthly_base_fee <= 0 || !hasPricePeriod(candidate)) {
    return [];
  }

  return others.filter((other) => (
    other.id !== candidate.id
    && !other.deleted_at
    && other.user_id === candidate.user_id
    && other.provider_id === candidate.provider_id
    && other.monthly_base_fee > 0
    && hasPricePeriod(other)
    && periodsOverlap(candidate.valid_from, candidate.valid_to, other.valid_from, other.valid_to)
  ));
}

/** Rejects overlapping positive-monthly-fee plans within one provider. */
export function assertNoPaidTariffOverlap(
  candidateVersions: readonly ChargingPlan[],
  existingProviderVersions: readonly ChargingPlan[],
): void {
  const candidateIds = new Set(candidateVersions.map((candidate) => candidate.id));
  const retainedVersions = existingProviderVersions.filter((existing) => !candidateIds.has(existing.id));

  for (const candidate of candidateVersions) {
    const conflicts = findPaidTariffConflicts(candidate, [...retainedVersions, ...candidateVersions]);

    if (conflicts.length > 0) {
      throw new PaidTariffOverlapError(candidate, conflicts);
    }
  }
}
