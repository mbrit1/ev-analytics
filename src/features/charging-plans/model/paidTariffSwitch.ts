import type { ChargingPlan } from '../../../infra/db';
import { findPaidTariffConflicts, PaidTariffOverlapError } from './chargingPlanInvariants';
import { addUtcDays, buildLogicalTariffs, formatUtcDate, getLogicalTariffKey, sortPlansByStartDate } from './logicalTariffs';

/** A paid overlap either identifies one version to shorten or explains why none can be offered. */
export type PaidTariffConflict = { conflicts: readonly ChargingPlan[] } & (
  | { kind: 'eligible'; incumbent: ChargingPlan; versions: readonly ChargingPlan[] }
  | { kind: 'retired'; name: string; finalActiveDate: string }
  | { kind: 'ineligible'; reason: 'multiple' | 'not-earlier' | 'same-tariff' }
);

/** A stored empty period belongs in the snapshot but supplies no prices or fees. */
export function hasPricePeriod(version: Pick<ChargingPlan, 'valid_from' | 'valid_to'>): boolean {
  return version.valid_to == null || version.valid_from.getTime() !== version.valid_to.getTime();
}

/** Decides from one provider history, including free prices that can keep a tariff editable. */
export function evaluatePaidTariffSwitch(
  candidate: ChargingPlan,
  providerVersions: readonly ChargingPlan[],
  today: Date,
): { kind: 'none' } | PaidTariffConflict {
  const conflicts = findPaidTariffConflicts(candidate, providerVersions.filter(hasPricePeriod));
  if (!conflicts.length) return { kind: 'none' };

  const affected = new Set(conflicts.map(getLogicalTariffKey));
  const history = providerVersions.filter((version) => (
    version.user_id === candidate.user_id && version.provider_id === candidate.provider_id
    && !version.deleted_at && affected.has(getLogicalTariffKey(version))
  ));
  const tariffs = buildLogicalTariffs(history.filter(hasPricePeriod), today);

  // With overlapping stored history, the last version to start may not be the last to end.
  let retired: { name: string; end: Date } | undefined;
  for (const tariff of tariffs) {
    if (tariff.lifecycle.kind !== 'retired') continue;
    for (const { valid_to: end } of tariff.versions) {
      if (end && (!retired || end > retired.end)) retired = { name: tariff.name, end };
    }
  }
  if (retired) {
    return { kind: 'retired', conflicts, name: retired.name, finalActiveDate: formatUtcDate(addUtcDays(retired.end, -1)) };
  }

  if (conflicts.length !== 1) return { kind: 'ineligible', conflicts, reason: 'multiple' };
  if (affected.has(getLogicalTariffKey(candidate))) return { kind: 'ineligible', conflicts, reason: 'same-tariff' };

  const [incumbent] = conflicts;
  if (incumbent.valid_from.getTime() >= candidate.valid_from.getTime()) {
    return { kind: 'ineligible', conflicts, reason: 'not-earlier' };
  }

  return { kind: 'eligible', conflicts, incumbent, versions: sortPlansByStartDate(history) };
}

/** Only a refused add carries a switch decision from the transaction that found the overlap. */
export class AddPaidTariffOverlapError extends PaidTariffOverlapError {
  readonly decision: PaidTariffConflict;

  constructor(candidate: ChargingPlan, decision: PaidTariffConflict) {
    super(candidate, decision.conflicts);
    this.decision = decision;
  }
}
